-- Supports recent same-category duplicate discovery before issue creation.
CREATE INDEX "Post_category_createdAt_idx"
ON "Post"("category", "createdAt");
