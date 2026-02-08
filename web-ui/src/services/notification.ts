/**
 * Global Notification Service
 *
 * Uses Ant Design's context-aware notification API (via App.useApp())
 * so that ConfigProvider theme tokens are applied automatically.
 */

import type { NotificationInstance } from 'antd/es/notification/interface';

let notificationApi: NotificationInstance | null = null;

export function setNotificationApi(api: NotificationInstance): void {
  notificationApi = api;
}

export function showError(message: string, description?: string): void {
  notificationApi?.error({
    message,
    description,
    placement: 'topRight',
    duration: 5,
  });
}

export function showSuccess(message: string, description?: string): void {
  notificationApi?.success({
    message,
    description,
    placement: 'topRight',
    duration: 3,
  });
}

export function showWarning(message: string, description?: string): void {
  notificationApi?.warning({
    message,
    description,
    placement: 'topRight',
    duration: 4,
  });
}
