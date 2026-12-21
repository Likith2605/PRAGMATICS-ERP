-- Restore the original built-in quotation layouts if a database was reset or
-- restored with schema_migrations retained but template rows missing. Existing
-- template configuration and quotation snapshots are left intact.
INSERT INTO quotation_templates (id,name,description,template_type,config,is_active,is_builtin)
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
    true,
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
    true,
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
        {"id":"itemName","label":"Description","type":"text","required":true},
        {"id":"unit","label":"Unit","type":"select","required":true},
        {"id":"gst","label":"GST%","type":"number"}
      ],
      "quantityTiers":[
        {"id":"tier-500","threshold":500,"label":"Up to 500 pcs"},
        {"id":"tier-1000","threshold":1000,"label":"1,000 pcs"},
        {"id":"tier-2000","threshold":2000,"label":"2,000 pcs"}
      ],
      "pricing":{"tierRule":"ranges","lineAmount":"unit_prices_only"},
      "units":["Nos","Each","Set","Box","Lot"],
      "display":{"currency":true,"tax":true,"companyInfo":true,"customerInfo":true,"terms":true,"header":true,"footer":true},
      "sections":{"companyInfo":true,"customerInfo":true,"terms":true},
      "tax":{"defaultGst":18},
      "termsAndConditions":"",
      "header":{"title":"Quantity-Based Quotation","text":""},
      "footer":"",
      "branding":{"logoUrl":""},
      "layout":{"pageSize":"A3","orientation":"landscape"}
    }
    $quantity$::jsonb,
    true,
    true
  )
ON CONFLICT (id) DO NOTHING;
