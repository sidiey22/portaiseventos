-- Foto opcional do item extra (caminho no armazenamento público "banners", pasta extras/).
alter table public.extras
  add column image_path text check (image_path is null or char_length(image_path) <= 200);
