-- Private bucket for raw customer photos, which may contain GPS metadata. The API re-encodes each
-- photo and publishes only the clean copy. Environments without Supabase Storage skip this step.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES (
      'review-uploads',
      'review-uploads',
      false,
      5242880,
      ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/avif']
    )
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;--> statement-breakpoint
-- Deleting a review used to drop its media references even though admins can restore it, leaving
-- live photos eligible for orphan cleanup. Rebuild them, including for deleted (restorable) rows.
INSERT INTO media_references (upload_id, owner_type, owner_id)
SELECT m.id, 'reviews', r.id
FROM product_reviews r
CROSS JOIN LATERAL unnest(r.image_urls) AS image(url)
JOIN media_uploads m ON m.public_url = image.url
WHERE m.deleted_at IS NULL
ON CONFLICT DO NOTHING;
