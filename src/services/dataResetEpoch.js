import { clearWorkflowDocumentCache } from '../utils/workflowFiles.js';

export const DATA_RESET_EPOCH_KEY = 'erp_data_reset_epoch';

const isUiPreference = (key) =>
    /^(?:ui(?:[_-].*|[A-Z].*)?|erp_ui.*|theme.*|sidebar.*|locale.*|language.*|accessibility.*|density.*|font.*|layout.*)$/i.test(key);

export const reconcileBusinessDataResetEpoch = async (
    epoch,
    storage = globalThis.localStorage
) => {
    if (epoch == null || String(epoch).trim() === '') return false;
    if (!storage) throw new Error('Local storage is unavailable while applying the ERP data reset.');
    const nextEpoch = String(epoch);
    if (storage.getItem(DATA_RESET_EPOCH_KEY) === nextEpoch) return false;

    const preserved = [];
    for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key === 'erp_auth' || isUiPreference(key)) {
            preserved.push([key, storage.getItem(key)]);
        }
    }
    storage.clear();
    for (const [key, value] of preserved) storage.setItem(key, value);
    storage.setItem(DATA_RESET_EPOCH_KEY, nextEpoch);
    await clearWorkflowDocumentCache();
    return true;
};

export const notifyBusinessDataResetEpochChange = () => {
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('erp-data-reset-epoch-changed'));
    }
};
