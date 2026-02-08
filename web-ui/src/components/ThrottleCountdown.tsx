import { useState, useEffect } from 'react';
import { Typography } from 'antd';
import { ClockCircleOutlined } from '@ant-design/icons';

const { Text } = Typography;

interface ThrottleCountdownProps {
  resumeAt: string;
}

export function ThrottleCountdown({ resumeAt }: ThrottleCountdownProps) {
  const [remaining, setRemaining] = useState(() => {
    const diff = new Date(resumeAt).getTime() - Date.now();
    return Math.max(0, Math.ceil(diff / 1000));
  });

  useEffect(() => {
    const interval = setInterval(() => {
      const diff = new Date(resumeAt).getTime() - Date.now();
      const secs = Math.max(0, Math.ceil(diff / 1000));
      setRemaining(secs);
      if (secs <= 0) {
        clearInterval(interval);
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [resumeAt]);

  return (
    <Text type="warning" style={{ fontSize: 13 }}>
      <ClockCircleOutlined style={{ marginRight: 6 }} />
      {remaining > 0 ? `Resuming in ${remaining}s` : 'Resuming...'}
    </Text>
  );
}
