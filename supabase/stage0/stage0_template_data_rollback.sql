-- ============================================================================
-- STAGE 0 ROLLBACK (REVIEW COPY. NOT EXECUTED ANYWHERE.)
-- Undoes stage0_template_data.sql. Safe to run if Stage 0 was only partly applied or never applied.
-- Same convention: the last line is ROLLBACK for a dry run; change it to COMMIT to really undo.
--
-- Product values are untouched by Stage 0 and by this file. Removing a field definition does not
-- delete values already saved on products (they stay in products.attributes and are ignored
-- by the form until the field comes back).
-- ============================================================================

BEGIN;

-- remove the 7 fields added by Stage 0
DELETE FROM attribute_definitions d
 USING attribute_templates t
 WHERE d.template_id = t.id
   AND (t.key, d.key) IN (('beauty_skincare','pa_rating'),
                          ('fashion_clothing','size_guide'),
                          ('fashion_shoes','fit'),
                          ('electronics_phones_computers','five_g'),
                          ('electronics_phones_computers','dual_sim'),
                          ('electronics_phones_computers','battery_health_pct'),
                          ('home_furniture_decor','needs_truck_delivery'));

-- skincare product types back to the original 8 (drops the 6 added by value)
UPDATE attribute_definitions d
   SET options = COALESCE((SELECT jsonb_agg(e ORDER BY ord)
                             FROM jsonb_array_elements(d.options) WITH ORDINALITY AS x(e, ord)
                            WHERE e->>'value' NOT IN ('cleansing_oil_balm','essence','sheet_mask',
                                                      'sleeping_mask','pimple_patch','sun_stick')), '[]'::jsonb)
  FROM attribute_templates t
 WHERE d.template_id = t.id AND t.key = 'beauty_skincare' AND d.key = 'product_type';

-- skincare concerns back to the original 7
UPDATE attribute_definitions d
   SET options = COALESCE((SELECT jsonb_agg(e ORDER BY ord)
                             FROM jsonb_array_elements(d.options) WITH ORDINALITY AS x(e, ord)
                            WHERE e->>'value' NOT IN ('melasma_pigmentation','brightening','firming_lifting')), '[]'::jsonb)
  FROM attribute_templates t
 WHERE d.template_id = t.id AND t.key = 'beauty_skincare' AND d.key = 'concern';

-- origin lists back to the original 5 (Western, not French/American)
UPDATE attribute_definitions d
   SET options = '[{"value":"korean","label":"Korean"},{"value":"japanese","label":"Japanese"},
                   {"value":"western","label":"Western"},{"value":"cambodian","label":"Cambodian"},
                   {"value":"other","label":"Other"}]'::jsonb
  FROM attribute_templates t
 WHERE d.template_id = t.id AND t.key IN ('beauty_skincare', 'beauty_cosmetics') AND d.key = 'origin';

-- cosmetics brand back to an empty list (it was empty before Stage 0)
UPDATE attribute_definitions d
   SET options = '[]'::jsonb
  FROM attribute_templates t
 WHERE d.template_id = t.id AND t.key = 'beauty_cosmetics' AND d.key = 'brand';

-- result
SELECT t.key AS template, d.key AS field, jsonb_array_length(d.options) AS options
  FROM attribute_definitions d JOIN attribute_templates t ON t.id = d.template_id
 WHERE (t.key, d.key) IN (('beauty_skincare','product_type'), ('beauty_skincare','concern'),
                          ('beauty_skincare','origin'), ('beauty_cosmetics','origin'),
                          ('beauty_cosmetics','brand'))
 ORDER BY 1, 2;
-- Expected: product_type 8, concern 7, skincare origin 5, cosmetics origin 5, cosmetics brand 0.
-- And the 7 new fields no longer exist.

ROLLBACK;   -- <- dry run. Change to COMMIT to really undo Stage 0.
