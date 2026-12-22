-- Creditable Builder Program, public short application, checked 2026-12-13.
-- Form: https://creditable.vc/apply
-- Field constraints: https://creditable.vc/openapi.json
-- Terms: https://creditable.vc/creditable.json and https://creditable.vc/perks
-- "What are you building?" has a 10-character minimum. Limits below are
-- characters, never words. The collaboration prompt appears with a peer link
-- or after opening "Applying with friends?". The deck can instead be a file.
-- Identity, email, optional interest choices, file uploads and consent are
-- handled on the original form. No consent or authority to send is implied.

DO $seed$
DECLARE
  program_id_new uuid;
  question_id uuid;
  item record;
BEGIN
  INSERT INTO programs (
    slug, name, organization, type, status, is_rolling, geo_focus,
    equity_taken, description, url
  ) VALUES (
    'creditable-builder-program', 'Creditable Builder Program', 'Creditable',
    'other', 'open', true, ARRAY['Global'], 0.07,
    'Free, private application for builders at any stage, in any sector or country. '
    'Provide a name, email, project title, short summary and explicit permission for review and follow-up. '
    'A deck or demo is optional. Each group member applies individually. '
    'Selected builders can discuss a funded $200/month AI plan, a private network and help with provider-dependent credits. '
    'The proposed 7% equity partnership requires a separate agreement. No cash check size or guaranteed credit value is published.',
    'https://creditable.vc/apply'
  )
  ON CONFLICT (slug) DO NOTHING
  RETURNING id INTO program_id_new;

  -- Preserve an existing program and its question set on replay.
  IF program_id_new IS NULL THEN
    RETURN;
  END IF;

  FOR item IN
    SELECT * FROM (VALUES
      (1, 'Project name or working title', 'product', 'text_short', 200, true, 'Project'),
      (2, 'What are you building?', 'product', 'text_long', 8000, true, 'Project'),
      (3, 'Deck link', 'other', 'url', 2000, false, 'Materials'),
      (4, 'Demo, app or skill link', 'product', 'url', 2000, false, 'Materials'),
      (5, 'Website or product link', 'product', 'url', 2000, false, 'Details'),
      (6, 'Stage', 'traction', 'text_short', 100, false, 'Details'),
      (7, 'Sector or focus', 'market', 'text_short', 200, false, 'Details'),
      (8, 'Country', 'other', 'text_short', 100, false, 'Details'),
      (9, 'What inspired you to build together?', 'team', 'text_long', 800, false, 'Applying with friends')
    ) AS fields(position, label, theme, kind, max_chars, required, section)
    ORDER BY position
  LOOP
    SELECT aq.id INTO question_id
    FROM archived_questions aq
    WHERE aq.text = item.label AND aq.theme = item.theme
    ORDER BY aq.created_at, aq.id
    LIMIT 1;

    IF question_id IS NULL THEN
      -- The program_questions insert trigger increments asked_by_count.
      INSERT INTO archived_questions (
        text, theme, response_type, asked_by_count, is_universal, example_programs
      ) VALUES (
        item.label, item.theme, item.kind::response_type, 0, false,
        ARRAY['Creditable Builder Program']
      )
      RETURNING id INTO question_id;
    END IF;

    INSERT INTO program_questions (
      program_id, archived_question_id, asked_as, char_limit, is_required, order_index, section
    ) VALUES (
      program_id_new, question_id, item.label, item.max_chars,
      item.required, item.position, item.section
    );
  END LOOP;
END;
$seed$;
