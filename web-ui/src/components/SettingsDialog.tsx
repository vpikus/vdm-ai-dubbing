import { useState, useEffect } from 'react';
import { Modal, Form, InputNumber, Alert } from 'antd';
import { getSettings, updateSettings } from '../services/api';
import { showSuccess, showError } from '../services/notification';

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

interface FormValues {
  downloadThrottleDelay: number;
}

export function SettingsDialog({ isOpen, onClose }: SettingsDialogProps) {
  const [form] = Form.useForm<FormValues>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      getSettings()
        .then((settings) => {
          form.setFieldsValue({
            downloadThrottleDelay: settings.downloadThrottleDelay,
          });
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : 'Failed to load settings');
        });
    }
  }, [isOpen, form]);

  const handleSubmit = async (values: FormValues) => {
    setError(null);
    setLoading(true);

    try {
      await updateSettings({
        downloadThrottleDelay: values.downloadThrottleDelay,
      });
      showSuccess('Settings saved', 'Download throttle delay updated');
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save settings';
      setError(message);
      showError('Failed to save settings', message);
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = () => {
    form.resetFields();
    setError(null);
    onClose();
  };

  return (
    <Modal
      title="Settings"
      open={isOpen}
      onOk={() => form.submit()}
      onCancel={handleCancel}
      okText="Save"
      confirmLoading={loading}
      destroyOnClose
    >
      <Form form={form} layout="vertical" onFinish={handleSubmit}>
        {error && <Alert message={error} type="error" showIcon style={{ marginBottom: 16 }} />}

        <Form.Item
          label="Download Throttle Delay (seconds)"
          name="downloadThrottleDelay"
          extra="Delay between consecutive downloads to prevent rate limiting. Set to 0 to disable."
          rules={[{ required: true, message: 'Please enter a value' }]}
        >
          <InputNumber min={0} max={3600} style={{ width: '100%' }} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
