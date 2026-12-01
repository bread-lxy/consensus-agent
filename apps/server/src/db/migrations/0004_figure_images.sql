ALTER TABLE research_entities ADD CONSTRAINT entity_id_task_unique UNIQUE (id, task_id);

CREATE TABLE research_figure_images (
  figure_id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
  png bytea NOT NULL,
  CONSTRAINT figure_image_entity_fk FOREIGN KEY (figure_id, task_id)
    REFERENCES research_entities(id, task_id) ON DELETE CASCADE,
  CONSTRAINT figure_image_size CHECK (octet_length(png) BETWEEN 8 AND 8388608)
);
CREATE INDEX figure_images_task_idx ON research_figure_images(task_id);
