import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { studioWallpapers } from "./studio-wallpapers.ts";

it("indexes only installed originals and returns the selected file, never the thumbnail or a renderer path", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-library-")));
  try {
    const album = join(root, "Ramulus", "Wallpapers", "Raycast");
    const thumbs = join(album, ".thumbnails");
    await mkdir(thumbs, { recursive: true });
    const library = studioWallpapers(root, join(root, "absent"), join(root, "absent"));
    const jpg = (edge: number) => Buffer.from([255, 216, 255, 192, 0, 7, 8, 0, edge, 0, edge, 255, 217]);
    await writeFile(join(thumbs, "blue.jpg"), jpg(8));
    await writeFile(join(thumbs, "missing.jpg"), jpg(8));
    await writeFile(join(album, "blue.jpg"), jpg(64));
    await writeFile(join(root, "private.jpg"), jpg(128));
    if (process.platform !== "win32") await symlink(join(root, "private.jpg"), join(album, "linked.jpg"));
    const rows = await library.list();
    expect(rows).toEqual([
      {
        name: "Blue",
        source: "Raycast",
        id: expect.any(String),
      },
    ]);
    const id = rows[0]!.id;
    expect(await library.previews([id, join(root, "private.jpg"), "__proto__"])).toEqual({
      [id]: `data:image/jpeg;base64,${jpg(8).toString("base64")}`,
    });
    expect(await library.previews(Array(13).fill(id))).toEqual({});
    await expect(library.image(join(root, "private.jpg"))).rejects.toThrow();
    expect(Buffer.from(await library.image(rows[0]?.id))).toEqual(jpg(64));
    await rm(join(album, "blue.jpg"));
    if (process.platform !== "win32") await symlink(join(root, "private.jpg"), join(album, "blue.jpg"));
    await expect(library.image(rows[0]?.id)).rejects.toThrow();
    expect(await library.list()).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("indexes nested system originals and naturally ordered, nonempty user albums without following folder links", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-albums-")));
  try {
    const base = join(root, "Ramulus", "Wallpapers"),
      system = join(root, "system"),
      tahoe = join(root, "tahoe");
    const horizon = join(system, ".wallpapers", "Sonoma Horizon");
    for (const folder of [horizon, tahoe, join(base, "Spring"), join(base, "empty"), join(base, ".hidden")])
      await mkdir(folder, { recursive: true });
    for (const path of [
      join(tahoe, "TahoeLight.heic"),
      join(tahoe, "Other.heic"),
      join(horizon, "Sonoma Horizon.heic"),
      join(system, "Ventura.madesktop"),
      join(base, ".hidden", "hidden.jpg"),
      join(base, "Spring", "spring-10.jpg"),
      join(base, "Spring", "spring-2.jpg"),
    ])
      await writeFile(path, "metadata only");
    if (process.platform !== "win32") await symlink(tahoe, join(base, "leak"));
    const library = studioWallpapers(root, system, tahoe);
    const rows = await library.list();
    expect(rows.map((x) => [x.source, x.name])).toEqual([
      ["macOS", "Tahoe Light"],
      ["macOS", "Sonoma Horizon"],
      ["Spring", "spring-2"],
      ["Spring", "spring-10"],
    ]);
    expect(JSON.stringify(rows)).not.toContain(root);
    await mkdir(join(base, "macOS"));
    const local = join(base, "macOS", "Tahoe Light.jpg");
    await writeFile(local, "prepared");
    const replacement = await library.list();
    expect(replacement.filter((row) => row.name === "Tahoe Light")).toHaveLength(1);
    expect(replacement[0]?.id).not.toBe(rows[0]?.id);
    await rm(local);
    await rm(join(base, "Spring"), { recursive: true });
    expect(await library.list()).toEqual(rows.slice(0, 2));
    await expect(library.image(rows[2]?.id)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
