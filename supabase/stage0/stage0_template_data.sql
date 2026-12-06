-- ============================================================================
-- STAGE 0: template data (REVIEW COPY. NOT EXECUTED ANYWHERE.)
-- ============================================================================
-- Source: docs/TEMPLATE_OPTIONS_AUDIT.md section 4 step 1, decision D.
-- Written against the LIVE state read on 2026-12-06 (read-only GETs), not only
-- against migration 036, because the live Skincare template was already edited
-- (Brand has 25 options; "For" id 173 and "Age group" id 174 were added).
--
-- Tables touched (no other table, no schema change, no code needed):
--   attribute_definitions   (7 rows INSERTED, 5 rows UPDATED: options only)
--   attribute_templates     (read only, to find template ids by key)
--   products                (read only, one safety pre-check)
--
-- Row counts
--   INSERT  7  attribute_definitions
--             beauty_skincare          pa_rating
--             fashion_clothing         size_guide
--             fashion_shoes            fit
--             electronics_phones_computers  five_g, dual_sim, battery_health_pct
--             home_furniture_decor     needs_truck_delivery
--   UPDATE  5  attribute_definitions (the "options" column only)
--             beauty_skincare   product_type  +6 options  (8 -> 14)
--             beauty_skincare   concern       +3 options  (7 -> 10)
--             beauty_skincare   origin        REPLACED    (5 -> 6: Western is split)
--             beauty_cosmetics  origin        REPLACED    (5 -> 6)
--             beauty_cosmetics  brand         0 -> 28 options (25 skincare brands + 3 makeup brands)
--
-- Duplicate handling
--   * New fields: INSERT ... ON CONFLICT (template_id, key) DO NOTHING.
--   * Added options: only the ones whose "value" is not already in the list
--     (matched on the snake_case value, so a re-run adds nothing).
--   * Replaced option lists (origin, cosmetics brand) are set to a fixed value, so a re-run is a no-op.
--   * The whole file can be run twice with the same result.
--
-- Safety
--   * One transaction. If any check fails, everything is undone.
--   * Pre-check: stops if any product already stores origin = 'western'
--     (we are removing that option). Live check on 2026-12-06: 0 products have details filled in.
--   * Existing product values are never edited. A definition's options only
--     control the form and the filters.
--   * Rollback: stage0_template_data_rollback.sql
--
-- NOT in this file: the "frontend size presets". They live in frontend code, not in the
-- database (audit F5), so they ship as a code change on the inventory-foundation branch.
--
-- HOW TO REVIEW: run it as is. The last statement is ROLLBACK, so nothing is saved and the
-- result tables show exactly what would change. To really apply it, change the last
-- line from ROLLBACK to COMMIT.
-- ============================================================================

BEGIN;

-- ── helpers (temporary, vanish at the end of the session) ───────────────────

-- "Serum / Ampoule" -> "serum_ampoule" (same rule as migration 036)
CREATE OR REPLACE FUNCTION pg_temp.opt_value(p_label text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT trim(both '_' from lower(regexp_replace(p_label, '[^A-Za-z0-9]+', '_', 'g')));
$$;

-- append options that are not in the list yet (compared by value), keep the order
CREATE OR REPLACE FUNCTION pg_temp.add_options(p_template text, p_field text, p_labels text[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  UPDATE attribute_definitions d
     SET options = d.options || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('value', pg_temp.opt_value(l), 'label', l) ORDER BY ord)
             FROM unnest(p_labels) WITH ORDINALITY AS u(l, ord)
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.options) e
                               WHERE e->>'value' = pg_temp.opt_value(l))
         ), '[]'::jsonb)
   FROM attribute_templates t
  WHERE d.template_id = t.id AND t.key = p_template AND d.key = p_field;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'add_options: field %/% not found', p_template, p_field; END IF;
  RETURN n;
END $$;

-- replace the whole option list
CREATE OR REPLACE FUNCTION pg_temp.set_options(p_template text, p_field text, p_labels text[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  UPDATE attribute_definitions d
     SET options = COALESCE((
           SELECT jsonb_agg(jsonb_build_object('value', pg_temp.opt_value(l), 'label', l) ORDER BY ord)
             FROM unnest(p_labels) WITH ORDINALITY AS u(l, ord)), '[]'::jsonb)
   FROM attribute_templates t
  WHERE d.template_id = t.id AND t.key = p_template AND d.key = p_field;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'set_options: field %/% not found', p_template, p_field; END IF;
  RETURN n;
END $$;

-- new field, skipped if the template already has that key
CREATE OR REPLACE FUNCTION pg_temp.add_field(p_template text, p_sort int, p_key text, p_label text, p_type text,
                                             p_unit text, p_options text[], p_filterable boolean,
                                             p_importance text, p_help text DEFAULT NULL,
                                             p_min numeric DEFAULT NULL, p_max numeric DEFAULT NULL) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  INSERT INTO attribute_definitions (template_id, key, label, type, unit, options, filterable, importance,
                                     help_text, min_value, max_value, sort_order)
  SELECT t.id, p_key, p_label, p_type, p_unit,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('value', pg_temp.opt_value(o), 'label', o) ORDER BY ord)
                     FROM unnest(p_options) WITH ORDINALITY AS u(o, ord)), '[]'::jsonb),
         p_filterable, p_importance, p_help, p_min, p_max, p_sort
    FROM attribute_templates t WHERE t.key = p_template
  ON CONFLICT (template_id, key) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- ── pre-checks ──────────────────────────────────────────────────────────────

DO $$
DECLARE missing text; used int;
BEGIN
  SELECT string_agg(k, ', ') INTO missing
    FROM unnest(ARRAY['beauty_skincare','beauty_cosmetics','fashion_clothing','fashion_shoes',
                      'electronics_phones_computers','home_furniture_decor']) k
   WHERE NOT EXISTS (SELECT 1 FROM attribute_templates WHERE key = k);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Stage 0 stopped: templates missing: %', missing; END IF;

  SELECT count(*) INTO used FROM products
   WHERE attributes->>'origin' = 'western'
      OR attributes->'origin' ? 'western';
  IF used > 0 THEN
    RAISE EXCEPTION 'Stage 0 stopped: % product(s) still use origin = western. Fix them first.', used;
  END IF;
END $$;

-- snapshot of what is about to change (shown in the result of the review run)
SELECT 'BEFORE' AS phase, t.key AS template, d.key AS field, jsonb_array_length(d.options) AS options, d.sort_order
  FROM attribute_definitions d JOIN attribute_templates t ON t.id = d.template_id
 WHERE (t.key, d.key) IN (('beauty_skincare','product_type'), ('beauty_skincare','concern'),
                          ('beauty_skincare','origin'), ('beauty_cosmetics','origin'),
                          ('beauty_cosmetics','brand'))
 ORDER BY t.key, d.sort_order;

-- ── 1. Skincare ─────────────────────────────────────────────────────────────

-- Product types: the best-sellers from the brand list that had no type (audit 2.1)
SELECT pg_temp.add_options('beauty_skincare', 'product_type',
  ARRAY['Cleansing oil / balm', 'Essence', 'Sheet mask', 'Sleeping mask', 'Pimple patch', 'Sun stick']);

-- Concerns Cambodian shoppers search for
SELECT pg_temp.add_options('beauty_skincare', 'concern',
  ARRAY['Melasma / Pigmentation', 'Brightening', 'Firming / Lifting']);

-- PA rating next to SPF (K-beauty sunscreens show PA++++), placed right after SPF (sort 70)
SELECT pg_temp.add_field('beauty_skincare', 75, 'pa_rating', 'PA rating', 'select', NULL,
  ARRAY['PA+', 'PA++', 'PA+++', 'PA++++'], true, 'optional', 'Sunscreens only');

-- Origin: "Western" is split into French and American
SELECT pg_temp.set_options('beauty_skincare', 'origin',
  ARRAY['Korean', 'Japanese', 'French', 'American', 'Cambodian', 'Other']);

-- ── 2. Cosmetics ────────────────────────────────────────────────────────────

SELECT pg_temp.set_options('beauty_cosmetics', 'origin',
  ARRAY['Korean', 'Japanese', 'French', 'American', 'Cambodian', 'Other']);

-- Brand suggestions: the 25 skincare brands (copied from the live field so spelling matches)
-- plus 3 makeup brands named in the audit (3CE, Rom&nd, Maybelline). REVIEW: edit the three
-- makeup brands before running if you want a different list.
UPDATE attribute_definitions d
   SET options = (SELECT s.options FROM attribute_definitions s
                    JOIN attribute_templates st ON st.id = s.template_id
                   WHERE st.key = 'beauty_skincare' AND s.key = 'brand')
 FROM attribute_templates t
WHERE d.template_id = t.id AND t.key = 'beauty_cosmetics' AND d.key = 'brand'
  AND d.options = '[]'::jsonb;                       -- only if still empty: never overwrite a shop-edited list

SELECT pg_temp.add_options('beauty_cosmetics', 'brand', ARRAY['3CE', 'Rom&nd', 'Maybelline']);

-- ── 3. Clothing: size guide ─────────────────────────────────────────────────

SELECT pg_temp.add_field('fashion_clothing', 90, 'size_guide', 'Size guide', 'text', NULL, NULL, false, 'optional',
  'e.g. M: chest 96 cm, length 70 cm. Fewer size questions from customers.');

-- ── 4. Shoes: fit ───────────────────────────────────────────────────────────

SELECT pg_temp.add_field('fashion_shoes', 80, 'fit', 'Fit', 'select', NULL,
  ARRAY['Runs small', 'True to size', 'Runs large'], false, 'optional', 'Sizes run differently by brand.');

-- ── 5. Phones & Computers: 5G, Dual SIM, battery health ─────────────────────

SELECT pg_temp.add_field('electronics_phones_computers', 100, 'five_g', '5G', 'boolean', NULL, NULL, true, 'optional');
SELECT pg_temp.add_field('electronics_phones_computers', 110, 'dual_sim', 'Dual SIM', 'boolean', NULL, NULL, true, 'optional');
SELECT pg_temp.add_field('electronics_phones_computers', 120, 'battery_health_pct', 'Battery health', 'number', '%', NULL, false, 'optional',
  'For used phones, as shown in the phone settings.', 0, 100);

-- ── 6. Furniture: large items ───────────────────────────────────────────────

SELECT pg_temp.add_field('home_furniture_decor', 100, 'needs_truck_delivery', 'Large item: needs truck delivery', 'boolean', NULL, NULL, false, 'optional',
  'Too big for a motorbike. How checkout treats this is decided later.');

-- ── result (the review run shows these before it rolls back) ────────────────

SELECT 'AFTER' AS phase, t.key AS template, d.key AS field, jsonb_array_length(d.options) AS options, d.sort_order
  FROM attribute_definitions d JOIN attribute_templates t ON t.id = d.template_id
 WHERE (t.key, d.key) IN (('beauty_skincare','product_type'), ('beauty_skincare','concern'),
                          ('beauty_skincare','origin'), ('beauty_skincare','pa_rating'),
                          ('beauty_cosmetics','origin'), ('beauty_cosmetics','brand'),
                          ('fashion_clothing','size_guide'), ('fashion_shoes','fit'),
                          ('electronics_phones_computers','five_g'),
                          ('electronics_phones_computers','dual_sim'),
                          ('electronics_phones_computers','battery_health_pct'),
                          ('home_furniture_decor','needs_truck_delivery'))
 ORDER BY t.key, d.sort_order;

-- Expected AFTER options: product_type 14, concern 10, skincare origin 6, pa_rating 4,
-- cosmetics origin 6, cosmetics brand 28, the other 6 new fields 0.

ROLLBACK;   -- <- review run. Change to COMMIT only after you approve the result above.
