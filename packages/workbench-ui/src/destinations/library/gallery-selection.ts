export type GallerySelection = {
  ids: ReadonlySet<string>;
  only: boolean;
  toggle: (id: string, range: boolean) => void;
};
