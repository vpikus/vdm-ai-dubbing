"""Main entry point for Download Worker."""

import json
import logging
import re
import signal
import sys
import threading
import time
import traceback
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import redis
import structlog

from .config import config
from .downloader import DownloadError, VideoDownloader, sanitize_filename
from .events import EventPublisher
from .types import DownloadJobData, JobStatus, MediaMetadata

# Configure structlog for PrintLogger (no stdlib processors)
structlog.configure(
    processors=[
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso"),
        structlog.processors.StackInfoRenderer(),
        structlog.processors.format_exc_info,
        structlog.processors.UnicodeDecoder(),
        structlog.processors.JSONRenderer(),
    ],
    wrapper_class=structlog.make_filtering_bound_logger(logging.DEBUG),
    context_class=dict,
    logger_factory=structlog.PrintLoggerFactory(),
    cache_logger_on_first_use=True,
)

logger = structlog.get_logger("downloader")

# Thread-safe shutdown event
shutdown_event = threading.Event()


def signal_handler(signum: int, _frame: Any) -> None:
    """Handle shutdown signals."""
    logger.info("Shutdown signal received", signal=signum)
    shutdown_event.set()


def parse_job_data(data: dict[str, Any]) -> DownloadJobData:
    """Parse job data from Redis queue."""
    return DownloadJobData(
        job_id=data["jobId"],
        url=data["url"],
        format_preset=data.get("formatPreset", "bestvideo+bestaudio"),
        output_container=data.get("outputContainer", "mkv"),
        requested_dubbing=data.get("requestedDubbing", False),
        target_lang=data.get("targetLang", "ru"),
        use_lively_voice=data.get("useLivelyVoice", False),
        download_subtitles=data.get("downloadSubtitles", False),
        temp_dir=data["tempDir"],
        final_path=data["finalPath"],
        proxy=data.get("proxy"),
        cookies_file=data.get("cookiesFile"),
        rate_limit=data.get("rateLimit"),
    )


def enqueue_bullmq_job(
    redis_client: redis.Redis, queue_name: str, job_data: dict[str, Any], job_name: str = "default"
) -> str:
    """Enqueue a job using BullMQ-compatible format."""
    # Get next job ID (BullMQ uses incrementing IDs)
    bull_job_id = redis_client.incr(f"bull:{queue_name}:id")

    # BullMQ job format
    job_payload = {
        "id": str(bull_job_id),
        "name": job_name,
        "data": json.dumps(job_data),
        "opts": json.dumps({"attempts": 3, "backoff": {"type": "exponential", "delay": 1000}}),
        "timestamp": int(time.time() * 1000),
        "delay": 0,
        "priority": 0,
        "processedOn": 0,
        "progress": 0,
    }

    # Store job data as hash
    redis_client.hset(f"bull:{queue_name}:{bull_job_id}", mapping=job_payload)

    # Add to waiting list (BullMQ uses lpush for FIFO with rpop)
    redis_client.lpush(f"bull:{queue_name}:wait", str(bull_job_id))

    return str(bull_job_id)


def enqueue_dub_job(
    redis_client: redis.Redis, job: DownloadJobData, video_path: str, metadata: MediaMetadata
) -> None:
    """Enqueue a dubbing job after successful download."""
    # Generate final path with proper filename: "Title [source_id].ext"
    title = sanitize_filename(metadata.source_title or "untitled")
    source_id = sanitize_filename(metadata.source_id or job.job_id)
    ext = job.output_container
    filename = f"{title} [{source_id}].{ext}"
    final_dir = Path(job.final_path).parent
    final_path = str(final_dir / filename)

    dub_job_data = {
        "jobId": job.job_id,
        "url": job.url,  # Pass original URL for VOT.js API
        "videoPath": video_path,
        "targetLang": job.target_lang,
        "useLivelyVoice": job.use_lively_voice,  # Pass lively voice setting
        "tempDir": job.temp_dir,
        "outputPath": f"{job.temp_dir}/dubbed.wav",
        "finalPath": final_path,  # Pass through for muxer
        "outputContainer": job.output_container,  # Pass through for muxer
    }

    # Add to BullMQ queue with proper format
    bull_job_id = enqueue_bullmq_job(redis_client, "dub", dub_job_data)
    logger.info("Enqueued dubbing job", job_id=job.job_id, bull_job_id=bull_job_id)


def process_job(
    redis_client: redis.Redis,
    event_publisher: EventPublisher,
    downloader: VideoDownloader,
    job_data: dict[str, Any],
    from_status: str = JobStatus.QUEUED,
) -> None:
    """Process a single download job."""
    job = parse_job_data(job_data)
    log = logger.bind(job_id=job.job_id)

    log.info("Processing download job", url=job.url)

    # Publish state change
    event_publisher.publish_state_change(job.job_id, from_status, JobStatus.DOWNLOADING)

    try:
        # Perform download
        video_path, metadata = downloader.download(job)

        log.info(
            "Download successful",
            video_path=video_path,
            title=metadata.source_title,
        )

        # Publish metadata
        video_path_obj = Path(video_path)
        file_size = video_path_obj.stat().st_size if video_path_obj.exists() else None
        event_publisher.publish_metadata(
            job_id=job.job_id,
            source_id=metadata.source_id,
            source_title=metadata.source_title,
            source_uploader=metadata.source_uploader,
            source_upload_date=metadata.source_upload_date,
            source_description=metadata.source_description,
            source_thumbnail_url=metadata.source_thumbnail_url,
            duration_sec=metadata.duration_sec,
            width=metadata.width,
            height=metadata.height,
            fps=metadata.fps,
            video_codec=metadata.video_codec,
            audio_codec=metadata.audio_codec,
            file_size_bytes=file_size,
            file_path=video_path,
        )

        # Update state
        if job.requested_dubbing:
            event_publisher.publish_state_change(
                job.job_id, JobStatus.DOWNLOADING, JobStatus.DOWNLOADED
            )
            # Enqueue dubbing job
            enqueue_dub_job(redis_client, job, video_path, metadata)
        else:
            # No dubbing - mark as complete
            event_publisher.publish_state_change(
                job.job_id, JobStatus.DOWNLOADING, JobStatus.COMPLETE
            )

        event_publisher.publish_log(
            job.job_id, "info", f"Download complete: {metadata.source_title}"
        )

    except DownloadError as e:
        log.error("Download failed", error=str(e), retryable=e.retryable)

        event_publisher.publish_error(
            job_id=job.job_id,
            code="DOWNLOAD_ERROR",
            error_message=str(e),
            retryable=e.retryable,
        )

        # Always mark as FAILED - yt-dlp already exhausted its internal retries
        # The retryable flag is informational for the user to manually retry
        event_publisher.publish_state_change(job.job_id, JobStatus.DOWNLOADING, JobStatus.FAILED)

        raise

    except Exception as e:
        log.error("Unexpected error", error=str(e))

        event_publisher.publish_error(
            job_id=job.job_id,
            code="UNEXPECTED_ERROR",
            error_message=str(e),
            retryable=False,
            stack=traceback.format_exc(),
        )

        event_publisher.publish_state_change(job.job_id, JobStatus.DOWNLOADING, JobStatus.FAILED)

        raise


def get_throttle_delay(redis_client: redis.Redis) -> float:
    """Read the download throttle delay setting from Redis."""
    try:
        value: bytes | None = redis_client.get("vdm:settings:downloadThrottleDelay")  # type: ignore[assignment]
        return float(value) if value else 0.0
    except (TypeError, ValueError):
        return 0.0


def wait_for_delay(
    seconds: float,
    redis_client: redis.Redis,
    job_id: str,
) -> bool:
    """Wait for the throttle delay, checking for shutdown and cancellation each second.

    Returns True if the delay completed normally, False if interrupted.
    """
    end_time = time.monotonic() + seconds
    while time.monotonic() < end_time:
        if shutdown_event.is_set():
            return False
        # Check if job was canceled during the delay
        if redis_client.exists(f"vdm:canceled:{job_id}"):
            return False
        time.sleep(min(1.0, max(0, end_time - time.monotonic())))
    return True


def consume_jobs(
    redis_client: redis.Redis,
    event_publisher: EventPublisher,
    downloader: VideoDownloader,
) -> None:
    """Consume jobs from the download queue."""
    queue_key = "download"
    last_completion_time: float | None = None

    logger.info("Starting job consumer", queue=queue_key)

    while not shutdown_event.is_set():
        try:
            # Block for 5 seconds waiting for a job
            result = redis_client.blpop([queue_key], timeout=5)

            if result is None:
                continue

            _, job_json = result  # type: ignore[misc]
            job_data = json.loads(job_json)
            job_id = job_data["jobId"]

            # Skip jobs that were canceled before the downloader reached them
            if redis_client.exists(f"vdm:canceled:{job_id}"):
                logger.info("Skipping canceled job", job_id=job_id)
                continue

            # --- Throttle delay ---
            was_delayed = False
            throttle_delay = get_throttle_delay(redis_client)
            if throttle_delay > 0 and last_completion_time is not None:
                elapsed = time.monotonic() - last_completion_time
                remaining = throttle_delay - elapsed
                if remaining > 0:
                    was_delayed = True
                    resume_at = (
                        (datetime.now(UTC) + timedelta(seconds=remaining))
                        .isoformat()
                        .replace("+00:00", "Z")
                    )

                    event_publisher.publish_state_change(
                        job_id,
                        JobStatus.QUEUED,
                        JobStatus.DELAYED,
                        resume_at=resume_at,
                    )
                    event_publisher.publish_log(
                        job_id,
                        "info",
                        f"Throttled: waiting {remaining:.0f}s before starting download",
                    )

                    if not wait_for_delay(remaining, redis_client, job_id):
                        if redis_client.exists(f"vdm:canceled:{job_id}"):
                            logger.info("Job canceled during delay", job_id=job_id)
                        else:
                            logger.info("Shutdown during delay", job_id=job_id)
                        continue

            from_status = JobStatus.DELAYED if was_delayed else JobStatus.QUEUED
            try:
                process_job(redis_client, event_publisher, downloader, job_data, from_status)
            except Exception as e:
                # Job failed, but continue processing other jobs
                logger.error("Job processing failed", error=str(e))

            last_completion_time = time.monotonic()

        except redis.exceptions.ConnectionError as e:
            logger.error("Redis connection error", error=str(e))
            time.sleep(5)  # Wait before reconnecting

        except Exception as e:
            logger.error("Unexpected error in job consumer", error=str(e))
            time.sleep(1)


def redact_redis_url(url: str) -> str:
    """Redact password from Redis URL for safe logging."""
    # Pattern: redis[s]://[username:]password@host:port (handles both redis:// and rediss://)
    return re.sub(r"(rediss?://[^:]*:)[^@]+(@)", r"\1***\2", url)


def main() -> None:
    """Main entry point."""
    logger.info(
        "Starting Download Worker",
        redis_url=redact_redis_url(config.redis_url),
        media_root=config.media_root,
    )

    # Register signal handlers
    signal.signal(signal.SIGTERM, signal_handler)
    signal.signal(signal.SIGINT, signal_handler)

    # Connect to Redis
    redis_client: redis.Redis | None = None
    try:
        redis_client = redis.Redis.from_url(config.redis_url)
        redis_client.ping()
        logger.info("Connected to Redis")
    except (redis.exceptions.ConnectionError, redis.exceptions.RedisError) as e:
        logger.error("Failed to connect to Redis", error=str(e))
        sys.exit(1)

    # Create event publisher and downloader
    event_publisher = EventPublisher(redis_client)
    downloader = VideoDownloader(event_publisher)

    # Start consuming jobs
    try:
        consume_jobs(redis_client, event_publisher, downloader)
    except KeyboardInterrupt:
        logger.info("Interrupted by user")
    finally:
        if redis_client is not None:
            redis_client.close()
        logger.info("Download Worker stopped")


if __name__ == "__main__":
    main()
