import { createHash } from 'node:crypto';

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const text = (value, fallback = '') => String(value ?? fallback).trim() || String(fallback);

/**
 * Consumables-only low-stock alert reconciliation.
 *
 * Effective reorder level is GREATEST(minimum_quantity, reorder_quantity)
 * (reorder_quantity falls back to inventory_items.reorder_level). An item is
 * low when a level is configured (> 0) and available stock (on-hand minus
 * reserved, from consumables_stock) is at or below that level. Zero available
 * stock is the critical case of the same condition.
 *
 * Episode state is kept in consumables_low_stock_alert_state so repeated
 * checks (dashboard reloads, further transactions while still low) never
 * duplicate a notification. When stock rises above the level the alert is
 * deactivated and its notification resolved; a later fall creates a new
 * episode/notification. Must be called inside the caller's transaction.
 */
export const reconcileConsumablesLowStock = async (client, actorEmail, itemCode) => {
  const itemResult = await client.query(
    `SELECT i.item_code,
            COALESCE(NULLIF(s.item_overrides->>'material',''), i.material_name) AS material_name,
            COALESCE(NULLIF(s.item_overrides->>'partNumber',''), NULLIF(i.payload->>'partNumber',''), '') AS part_number,
            COALESCE(NULLIF(s.item_overrides->>'unit',''), i.unit, 'Nos') AS unit,
            GREATEST(0, COALESCE(s.quantity,0) - COALESCE(s.reserved_qty,0)) AS available_qty,
            COALESCE(s.minimum_quantity,0) AS minimum_quantity,
            COALESCE(s.reorder_quantity, i.reorder_level, 0) AS reorder_quantity
       FROM inventory_items i
       LEFT JOIN consumables_stock s USING(item_code)
      WHERE i.item_code=$1 AND i.deleted_at IS NULL
        AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables')`,
    [itemCode]
  );
  const item = itemResult.rows[0];
  if (!item) return { active: false, availableQty: 0, reorderLevel: 0 };

  const availableQty = num(item.available_qty);
  const reorderLevel = Math.max(num(item.minimum_quantity), num(item.reorder_quantity));
  const active = reorderLevel > 0 && availableQty <= reorderLevel;

  const stateResult = await client.query(
    'SELECT is_active,episode FROM consumables_low_stock_alert_state WHERE item_code=$1 FOR UPDATE',
    [item.item_code]
  );
  const state = stateResult.rows[0] || null;

  if (!active) {
    if (state?.is_active) {
      await client.query(
        `UPDATE consumables_low_stock_alert_state SET is_active=false,updated_at=now() WHERE item_code=$1`,
        [item.item_code]
      );
      await client.query(
        `UPDATE erp_notifications SET resolved_at=now()
          WHERE notification_type='consumables_low_stock_alert' AND reference_id=$1 AND resolved_at IS NULL`,
        [item.item_code]
      );
    }
    return { active: false, availableQty, reorderLevel };
  }

  // A continuing low-stock episode is not duplicated. When stock reaches zero
  // it is refreshed in place so the same alert escalates to Critical.
  const critical = availableQty <= 0;
  if (state?.is_active && !critical) {
    return { active: true, availableQty, reorderLevel, duplicate: true, episode: Number(state.episode || 0) };
  }
  const duplicate = Boolean(state?.is_active);
  let episode = Number(state?.episode || 0);
  if (!duplicate) {
    episode += 1;
    if (state) {
      await client.query(
        `UPDATE consumables_low_stock_alert_state SET is_active=true,episode=$2,updated_at=now() WHERE item_code=$1`,
        [item.item_code, episode]
      );
    } else {
      await client.query(
        `INSERT INTO consumables_low_stock_alert_state(item_code,is_active,episode) VALUES($1,true,$2)`,
        [item.item_code, episode]
      );
    }
  }

  const eventKey = `consumables-low-stock:${item.item_code}:${episode}`;
  const notificationId = `consumables-low-stock-${createHash('sha256').update(eventKey).digest('hex').slice(0, 40)}`;
  const unit = text(item.unit, 'Nos');
  const label = `${item.material_name || item.item_code}${item.part_number ? ` (${item.part_number})` : ''} [${item.item_code}]`;
  const shortage = Math.max(0, reorderLevel - availableQty);
  const message = `${label} is ${critical ? 'out of stock' : 'at or below its reorder level'}. Available stock: ${availableQty} ${unit}. Reorder level: ${reorderLevel} ${unit}. Shortage: ${shortage} ${unit}.`;
  const alertMetadata = {
    itemCode: item.item_code,
    materialName: item.material_name || item.item_code,
    partNumber: item.part_number || '',
    availableQty,
    minimumStock: num(item.minimum_quantity),
    reorderLevel,
    requiredReplenishment: shortage,
    unit,
    stockStatus: critical ? 'OUT_OF_STOCK' : 'LOW_STOCK'
  };
  await client.query(
    `INSERT INTO erp_notifications(
       id,event_key,target_department,notification_type,title,message,reference_id,
       navigation_path,created_by,category,severity,source_department,document_type,
       document_number,action,action_required,initiator_email,metadata,target_permission
     ) VALUES($1,$2,'Store Department','consumables_low_stock_alert',$3,$4,$5,$6,$7,'alerts',$8,'Store Department','Consumables Stock',$5,$9,$10,$7,$11::jsonb,$12)
     ON CONFLICT(event_key) DO UPDATE SET
       title=EXCLUDED.title,
       message=EXCLUDED.message,
       severity=EXCLUDED.severity,
       action_required=EXCLUDED.action_required,
       metadata=EXCLUDED.metadata`,
    [
      notificationId,
      eventKey,
      critical ? 'CRITICAL STOCK ALERT' : 'LOW STOCK ALERT',
      message,
      item.item_code,
      `/store/consumables/inventory?lowStock=1&itemCode=${encodeURIComponent(item.item_code)}`,
      actorEmail || 'System',
      critical ? 'critical' : 'danger',
      critical ? 'Replenish stock immediately' : 'Review and replenish stock',
      critical ? 'Restock item to prevent stock-out' : 'Raise replenishment for low stock',
      JSON.stringify(alertMetadata),
      'inventory.adjust'
    ]
  );
  return { active: true, availableQty, reorderLevel, duplicate, episode };
};

/** Reconciles every configured Consumables item (used by the reorder-alerts read). */
export const reconcileAllConsumablesLowStock = async (client, actorEmail) => {
  const items = await client.query(
    `SELECT i.item_code FROM inventory_items i LEFT JOIN consumables_stock s USING(item_code)
      WHERE i.deleted_at IS NULL AND (s.item_code IS NOT NULL OR lower(COALESCE(i.category,''))='consumables')
        AND GREATEST(COALESCE(s.minimum_quantity,0), COALESCE(s.reorder_quantity, i.reorder_level, 0)) > 0
      ORDER BY i.item_code`
  );
  for (const item of items.rows) {
    await reconcileConsumablesLowStock(client, actorEmail, item.item_code);
  }
};

export default { reconcileConsumablesLowStock, reconcileAllConsumablesLowStock };
