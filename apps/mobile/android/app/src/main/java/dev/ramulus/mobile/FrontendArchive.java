package dev.ramulus.mobile;

import android.content.res.AssetManager;
import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;
import org.json.JSONArray;

/** Gzip of a four-byte big-endian index length, UTF-8 JSON rows and consecutive changed files.
 * Reuse is always relative to the immutable public/ assets in this APK. */
final class FrontendArchive {
  private static final int INDEX_LIMIT = 1024 * 1024;
  private static final Pattern NAME = Pattern.compile(
      "^(?:index\\.html|(?:assets/|legal/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*\\.(?:js|mjs|css|json|wasm|bcmap|pfb|woff2?|ttf|otf|png|jpg|jpeg|webp|avif|gif|ico|svg|md|txt)|legal/LICENSE)$");

  static void require(boolean condition) throws IOException {
    if (!condition) throw new IOException("Invalid frontend patch");
  }

  static String hex(byte[] bytes) {
    StringBuilder value = new StringBuilder(bytes.length * 2);
    for (byte b : bytes) value.append(Integer.toHexString((b & 0xff) | 256).substring(1));
    return value.toString();
  }

  private static void verifyFile(InputStream in, File out, int size, String hash, byte[] buffer) throws Exception {
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    try (FileOutputStream dest = out == null ? null : new FileOutputStream(out)) {
      int left = size;
      while (left > 0) {
        int read = in.read(buffer, 0, Math.min(buffer.length, left));
        require(read > 0);
        digest.update(buffer, 0, read);
        if (dest != null) dest.write(buffer, 0, read);
        left -= read;
      }
      require(hash.equals(hex(digest.digest())));
    }
  }

  static void extract(File archive, File slot, String indexDigest, AssetManager assets) throws Exception {
    try (DataInputStream stream = new DataInputStream(new GZIPInputStream(
        new BufferedInputStream(new FileInputStream(archive)), 65536))) {
      int length = stream.readInt();
      require(length > 0 && length <= INDEX_LIMIT);
      byte[] index = new byte[length];
      stream.readFully(index);
      verify(slot, indexDigest, index, stream, assets);
      require(stream.read() == -1);
      Files.write(new File(slot, "index.json").toPath(), index);
    }
  }

  static File check(File slot, String indexDigest) throws Exception {
    File index = new File(slot, "index.json");
    require(index.isFile() && index.length() <= INDEX_LIMIT);
    return verify(slot, indexDigest, Files.readAllBytes(index.toPath()), null, null);
  }

  private static File verify(File slot, String indexDigest, byte[] index, DataInputStream stream,
      AssetManager assets) throws Exception {
    require(indexDigest.equals(hex(MessageDigest.getInstance("SHA-256").digest(index))));
    JSONArray rows = new JSONArray(new String(index, StandardCharsets.UTF_8));
    require(rows.length() > 0 && rows.length() <= 2048);
    File site = new File(slot, "site");
    Set<String> seen = new HashSet<>();
    byte[] buffer = new byte[65536];
    long total = 0;
    for (int i = 0; i < rows.length(); i++) {
      JSONArray row = rows.getJSONArray(i);
      String name = row.getString(0);
      long size = row.getLong(1);
      String hash = row.getString(2);
      boolean reuse = row.getBoolean(3);
      require(row.length() == 4 && name.length() <= 240 && NAME.matcher(name).matches()
          && seen.add(name.toLowerCase(Locale.ROOT)) && size >= 0 && size <= 24 * INDEX_LIMIT);
      total += size;
      require(total <= 96L * INDEX_LIMIT);
      File file = new File(site, name);
      require(file.getAbsolutePath().equals(file.getCanonicalPath()));
      if (stream == null) {
        require(file.isFile() && file.length() == size);
        try (InputStream source = new FileInputStream(file)) {
          verifyFile(source, null, (int)size, hash, buffer);
        }
      } else {
        File parent = file.getParentFile();
        require(parent.isDirectory() || parent.mkdirs());
        if (reuse) {
          try (InputStream source = assets.open("public/" + name, AssetManager.ACCESS_STREAMING)) {
            verifyFile(source, file, (int)size, hash, buffer);
            require(source.read() == -1);
          }
        } else {
          verifyFile(stream, file, (int)size, hash, buffer);
        }
      }
    }
    require(new File(site, "index.html").length() > 0);
    if (stream == null) {
      try (var paths = Files.walk(site.toPath())) {
        require(paths.filter(path -> !Files.isDirectory(path, java.nio.file.LinkOption.NOFOLLOW_LINKS)).count() == rows.length());
      }
    }
    return site;
  }
}
