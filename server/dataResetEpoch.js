import { getPool } from './database.js';

export const getBusinessDataResetEpoch = async (executor = getPool()) => {
    const result = await executor.query(
        `SELECT setting_value ->> 'epoch' AS epoch
         FROM public.erp_system_settings
         WHERE setting_key = 'business_data_reset_epoch'`
    );
    return result.rows[0]?.epoch || null;
};

export const createResetEpochGuard = (readEpoch = getBusinessDataResetEpoch) =>
    async (req, res, next) => {
        try {
            const currentEpoch = await readEpoch();
            if (!currentEpoch || req.get('x-erp-reset-epoch') === currentEpoch) return next();
            return res.status(409).json({
                error: 'This browser has data from before the business-data reset. Refresh and sign in again.',
                code: 'RESET_EPOCH_MISMATCH',
                resetEpoch: currentEpoch
            });
        } catch (error) {
            return next(error);
        }
    };

export const requireCurrentResetEpoch = createResetEpochGuard();
