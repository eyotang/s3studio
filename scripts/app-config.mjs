import { readFile } from "node:fs/promises";

export const appConfig = JSON.parse(
  await readFile(new URL("../packaging/app.json", import.meta.url), "utf8"),
);

// Packaging and post-publication checks must agree on the installer for each key.
export const releasePackages = [
  [".exe", "windows_x64-setup.exe", "windows-x86_64-nsis"],
  [".msi", "windows_x64.msi", "windows-x86_64-msi"],
  [".dmg", "macOS_universal.dmg"],
  [".deb", "ubuntu22.04_amd64.deb"],
  [".AppImage", "linux_x86_64.AppImage", "linux-x86_64-appimage"],
  [".pkg.tar.zst", "omarchy_x86_64.pkg.tar.zst"],
];

export async function checkApplicationVersions() {
  for (const name of ["src-nsh", "src-core"]) {
    const file = new URL(`../${name}/Cargo.toml`, import.meta.url);
    const cargo = await readFile(file, "utf8");
    if (cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1] !== appConfig.version)
      throw new Error(`Version mismatch in ${name}/Cargo.toml`);
  }
}
