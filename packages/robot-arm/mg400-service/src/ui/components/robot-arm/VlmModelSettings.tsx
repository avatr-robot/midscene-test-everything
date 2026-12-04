import {
  Alert,
  App,
  AutoComplete,
  Button,
  Form,
  Input,
  Modal,
  Segmented,
  Space,
  Typography,
} from 'antd';
import { ScanEye } from 'lucide-react';
import { useRef, useState } from 'react';
import { t, useT } from '../../i18n';
import {
  EMPTY_VLM_MODEL_SETTINGS,
  VLM_PROVIDER_PRESETS,
  type VlmModelSettings as VlmModelSettingsValue,
  applyVlmProviderSelection,
  clearBackupVlmModelSettings,
  clearVlmModelSettings,
  findVlmModelPreset,
  findVlmProviderPreset,
  isVlmModelSettingsComplete,
  loadBackupVlmModelSettings,
  loadVlmModelSettings,
  saveBackupVlmModelSettings,
  saveVlmModelSettings,
} from './vlm-model-settings';

const modelStorage = {
  primary: {
    load: loadVlmModelSettings,
    save: saveVlmModelSettings,
    clear: clearVlmModelSettings,
  },
  backup: {
    load: loadBackupVlmModelSettings,
    save: saveBackupVlmModelSettings,
    clear: clearBackupVlmModelSettings,
  },
};
type ModelRole = keyof typeof modelStorage;

function loadDrafts(): Record<ModelRole, VlmModelSettingsValue> {
  return {
    primary: modelStorage.primary.load() ?? EMPTY_VLM_MODEL_SETTINGS,
    backup: modelStorage.backup.load() ?? EMPTY_VLM_MODEL_SETTINGS,
  };
}

export function VlmModelSettings() {
  const label = useT();
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<ModelRole>('primary');
  const [drafts, setDrafts] = useState(loadDrafts);
  const savedDrafts = useRef(drafts);
  const [error, setError] = useState<string>();
  const value = drafts[role];
  const isBackup = role === 'backup';
  const complete = isVlmModelSettingsComplete(value);

  const openDialog = () => {
    const settings = loadDrafts();
    savedDrafts.current = settings;
    setDrafts(settings);
    setRole('primary');
    setError(undefined);
    setOpen(true);
  };
  const updateDraft = (
    change: (current: VlmModelSettingsValue) => VlmModelSettingsValue,
  ) => {
    setDrafts((current) => ({ ...current, [role]: change(current[role]) }));
    setError(undefined);
  };
  const update = (field: keyof VlmModelSettingsValue, next: string) => {
    updateDraft((current) => ({ ...current, [field]: next }));
  };
  const providerPreset = findVlmProviderPreset(value.provider);
  const providerOptions = VLM_PROVIDER_PRESETS.map((provider) => ({
    value: provider.name,
    label: provider.label,
  }));
  const modelOptions = (providerPreset?.models ?? []).map((model) => ({
    value: model.name,
    label: `${model.label} · ${model.name}`,
  }));
  const selectProvider = (provider?: string) => {
    updateDraft((current) => applyVlmProviderSelection(current, provider));
  };
  const selectModel = (modelName: string) => {
    const model = findVlmModelPreset(value.provider, modelName);
    updateDraft((current) => ({
      ...current,
      modelName,
      modelFamily: model?.family ?? current.modelFamily,
      baseUrl: model
        ? (providerPreset?.baseUrl ?? current.baseUrl)
        : current.baseUrl,
    }));
  };
  const setSaved = (settings: VlmModelSettingsValue) => {
    savedDrafts.current = { ...savedDrafts.current, [role]: settings };
    setDrafts((current) => ({ ...current, [role]: settings }));
    setError(undefined);
  };
  const clear = () => {
    try {
      modelStorage[role].clear();
      setSaved(EMPTY_VLM_MODEL_SETTINGS);
      message.success(t('Stored model settings cleared'));
    } catch {
      setError(t('Unable to clear saved model settings in this browser.'));
    }
  };
  const save = () => {
    try {
      setSaved(modelStorage[role].save(value));
      message.success(t('Model configuration saved'));
      const otherRole = isBackup ? 'primary' : 'backup';
      if (drafts[otherRole] === savedDrafts.current[otherRole]) setOpen(false);
    } catch {
      setError(t('Unable to save model settings in this browser.'));
    }
  };

  return (
    <>
      <Button
        type="text"
        aria-label={t('Model configuration')}
        title={t('Model configuration')}
        icon={<ScanEye size={16} />}
        onClick={openDialog}
      >
        {t('Model configuration')}
      </Button>
      <Modal
        centered
        destroyOnClose
        className="robot-dialog vlm-model-settings-dialog"
        open={open}
        title={
          <Space>
            <ScanEye size={18} />
            {t('Model configuration')}
          </Space>
        }
        onCancel={() => setOpen(false)}
        footer={[
          <Button key="clear" type="text" danger onClick={clear}>
            {label(
              isBackup ? 'clearBackupVisionModel' : 'clearPrimaryVisionModel',
            )}
          </Button>,
          <Button key="cancel" onClick={() => setOpen(false)}>
            {t('Cancel')}
          </Button>,
          <Button key="save" type="primary" disabled={!complete} onClick={save}>
            {label(
              isBackup ? 'saveBackupVisionModel' : 'savePrimaryVisionModel',
            )}
          </Button>,
        ]}
      >
        <Segmented<ModelRole>
          block
          style={{ marginBottom: 12 }}
          aria-label={label('modelRole')}
          options={[
            { label: label('primaryVisionModel'), value: 'primary' },
            { label: label('backupVisionModel'), value: 'backup' },
          ]}
          value={role}
          onChange={(next) => {
            setRole(next);
            setError(undefined);
          }}
        />
        <Form key={role} layout="vertical">
          <Form.Item label={t('Provider')}>
            <AutoComplete
              allowClear
              aria-label={t('Provider')}
              filterOption={(input, option) =>
                String(option?.value ?? '')
                  .toLowerCase()
                  .includes(input.toLowerCase())
              }
              onChange={selectProvider}
              options={providerOptions}
              placeholder={t('Select a provider')}
              value={value.provider}
            />
          </Form.Item>
          <Form.Item label={t('Model Name')} required>
            <AutoComplete
              allowClear
              aria-label={t('Model Name')}
              filterOption={(input, option) =>
                String(option?.value ?? '')
                  .toLowerCase()
                  .includes(input.toLowerCase())
              }
              value={value.modelName}
              onChange={(modelName) => update('modelName', modelName ?? '')}
              onSelect={selectModel}
              options={modelOptions}
              placeholder={t('Select or enter a model name')}
            />
          </Form.Item>
          <Form.Item label={t('Model Family')} required>
            <Input
              allowClear
              aria-label={t('Model Family')}
              value={value.modelFamily}
              onChange={(event) => update('modelFamily', event.target.value)}
              placeholder={t('Model family, e.g. qwen3.6')}
            />
          </Form.Item>
          <Form.Item label={t('Base URL')} required>
            <Input
              allowClear
              aria-label={t('Model Base URL')}
              type="url"
              value={value.baseUrl}
              onChange={(event) => update('baseUrl', event.target.value)}
              placeholder={t('OpenAI compatible base URL')}
            />
          </Form.Item>
          <Form.Item label={t('API Key')} required>
            <Input.Password
              aria-label={t('Model API Key')}
              autoComplete="off"
              value={value.apiKey}
              onChange={(event) => update('apiKey', event.target.value)}
              placeholder={t('API Key')}
            />
          </Form.Item>
        </Form>
        {error && <Alert type="error" showIcon message={error} />}
        <Typography.Paragraph
          className="vlm-model-settings-note"
          type="secondary"
        >
          {t(
            'Model presets fill the family and base URL only. You can clear any field and enter it manually. Settings and the API key stay in this browser.',
          )}
        </Typography.Paragraph>
      </Modal>
    </>
  );
}
