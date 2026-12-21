CREATE TABLE IF NOT EXISTS quotation_templates (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  template_type text NOT NULL CHECK (template_type IN ('standard', 'quantity_based')),
  config jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  is_active boolean NOT NULL DEFAULT true,
  is_builtin boolean NOT NULL DEFAULT false,
  created_by text NOT NULL DEFAULT 'system',
  updated_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO quotation_templates (id,name,description,template_type,config,is_builtin)
VALUES
  (
    'standard_part',
    'Standard Quotation',
    'Existing standard quotation format.',
    'standard',
    $standard$
    {
      "templateType":"standard",
      "columns":[
        {"id":"partNumber","label":"Item / Part No.","type":"text","width":"150px"},
        {"id":"itemName","label":"Item Description","type":"text","main":true,"width":"260px","required":true},
        {"id":"hsnSac","label":"HSN/SAC","type":"text","width":"110px"},
        {"id":"quantity","label":"Qty","type":"number","width":"90px","required":true},
        {"id":"unit","label":"Unit","type":"select","width":"110px"},
        {"id":"unitPrice","label":"Price","type":"number","width":"125px","required":true},
        {"id":"gst","label":"GST%","type":"number","width":"85px"},
        {"id":"amount","label":"Amount","type":"readonly","width":"140px"}
      ],
      "quantityTiers":[],
      "pricing":{"tierRule":"ranges","lineAmount":"quantity_times_unit_price"},
      "units":["Nos","Each","Kg","Meter","Set","Box","Lot"],
      "display":{"currency":true,"tax":true,"companyInfo":true,"customerInfo":true,"terms":true,"header":true,"footer":true},
      "sections":{"companyInfo":true,"customerInfo":true,"terms":true},
      "tax":{"defaultGst":18},
      "termsAndConditions":"",
      "header":{"title":"Quotation","text":""},
      "footer":"",
      "branding":{"logoUrl":""},
      "layout":{"pageSize":"A4","orientation":"portrait"}
    }
    $standard$::jsonb,
    true
  ),
  (
    'machine_equipment',
    'Machine / Equipment',
    'Machine and equipment quotation format with technical fields and sub-parts.',
    'standard',
    $machine$
    {
      "templateType":"standard",
      "columns":[
        {"id":"partNumber","label":"Item / Part No.","type":"text","width":"150px"},
        {"id":"itemName","label":"Item Description","type":"text","main":true,"width":"260px","required":true},
        {"id":"hsnSac","label":"HSN/SAC","type":"text","width":"110px"},
        {"id":"quantity","label":"Qty","type":"number","width":"90px","required":true},
        {"id":"unit","label":"Unit","type":"select","width":"110px"},
        {"id":"unitPrice","label":"Price","type":"number","width":"125px","required":true},
        {"id":"gst","label":"GST%","type":"number","width":"85px"},
        {"id":"amount","label":"Amount","type":"readonly","width":"140px"},
        {"id":"techSpecs","label":"Tech Specs","type":"textarea","secondary":true,"width":"200px"},
        {"id":"scope","label":"Scope of Supply","type":"textarea","secondary":true,"width":"180px"}
      ],
      "quantityTiers":[],
      "pricing":{"tierRule":"ranges","lineAmount":"quantity_times_unit_price"},
      "units":["Nos","Each","Kg","Meter","Set","Box","Lot"],
      "display":{"currency":true,"tax":true,"companyInfo":true,"customerInfo":true,"terms":true,"header":true,"footer":true},
      "sections":{"companyInfo":true,"customerInfo":true,"terms":true},
      "tax":{"defaultGst":18},
      "termsAndConditions":"",
      "header":{"title":"Quotation","text":""},
      "footer":"",
      "branding":{"logoUrl":""},
      "layout":{"pageSize":"A4","orientation":"portrait"},
      "features":{"subParts":true}
    }
    $machine$::jsonb,
    true
  ),
  (
    'quantity_based_pricing',
    'Quantity-Based Pricing Quotation',
    'Unit prices vary by configured order-quantity ranges.',
    'quantity_based',
    $quantity$
    {
      "templateType":"quantity_based",
      "columns":[
        {"id":"partNumber","label":"Item / Part No.","type":"text","required":true},
        {"id":"itemName","label":"Description","type":"text"},
        {"id":"unit","label":"Unit","type":"select"},
        {"id":"quantity","label":"Order Qty","type":"number","required":true},
        {"id":"selectedTier","label":"Selected Tier","type":"readonly"},
        {"id":"unitPrice","label":"Selected Unit Price","type":"readonly","required":true},
        {"id":"gst","label":"GST%","type":"number"},
        {"id":"amount","label":"Amount","type":"readonly"}
      ],
      "quantityTiers":[
        {"id":"tier-500","threshold":500,"label":"Up to 500 pcs"},
        {"id":"tier-1000","threshold":1000,"label":"1,000 pcs"},
        {"id":"tier-2000","threshold":2000,"label":"2,000 pcs"},
        {"id":"tier-5000","threshold":5000,"label":"5,000 pcs"}
      ],
      "pricing":{"tierRule":"ranges","lineAmount":"quantity_times_selected_tier_price"},
      "units":["Nos","Each","Set","Box","Lot"],
      "display":{"currency":true,"tax":true,"companyInfo":true,"customerInfo":true,"terms":true,"header":true,"footer":true},
      "sections":{"companyInfo":true,"customerInfo":true,"terms":true},
      "tax":{"defaultGst":18},
      "termsAndConditions":"",
      "header":{"title":"Quantity-Based Quotation","text":""},
      "footer":"",
      "branding":{"logoUrl":""},
      "layout":{"pageSize":"A4","orientation":"landscape"}
    }
    $quantity$::jsonb,
    true
  )
ON CONFLICT (id) DO NOTHING;

ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS template_id text NOT NULL DEFAULT 'standard_part',
  ADD COLUMN IF NOT EXISTS template_version integer NOT NULL DEFAULT 1 CHECK (template_version > 0),
  ADD COLUMN IF NOT EXISTS template_snapshot jsonb;

UPDATE quotations AS q
SET template_id = COALESCE(NULLIF(q.payload->'quotationDetails'->>'quotationTemplate', ''), 'standard_part');

UPDATE quotations AS q
SET template_version = t.version,
    template_snapshot = COALESCE(
      NULLIF(q.payload->'quotationDetails'->'templateSnapshot', 'null'::jsonb),
      t.config
    )
FROM quotation_templates AS t
WHERE t.id = q.template_id;

ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS tier_prices jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE quotation_items
SET tier_prices = CASE
  WHEN jsonb_typeof(payload->'tierPrices') = 'object' THEN payload->'tierPrices'
  ELSE '{}'::jsonb
END;

CREATE INDEX IF NOT EXISTS quotation_templates_active_idx
  ON quotation_templates (is_active, name);

CREATE INDEX IF NOT EXISTS quotations_template_idx
  ON quotations (template_id, template_version);
