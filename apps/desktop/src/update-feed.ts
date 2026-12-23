// The desktop release workflow and packaged betas read the same published version.

/** The feed, as electron-builder writes it and electron-updater reads it. */
export const FEED = "latest-mac.yml";

/** The version the feed offers. */
export function versionOf(feed: string): string {
  const version = /^version: '?([^'\s]+)'?$/m.exec(feed)?.[1];
  if (version === undefined) throw new Error(`The feed names no version:\n${feed}`);
  return version;
}

/** Whether `version` comes after `published`, each like 1.2.3, as any does where none is published. */
export function isLater(version: string, published: string | null): boolean {
  const ours = numbersOf(version);
  if (published === null) return true;
  const theirs = numbersOf(published);
  const differing = ours.findIndex((number, index) => number !== theirs[index]);
  return differing !== -1 && ours[differing]! > theirs[differing]!;
}

/** The disk image of the version published last, for Macs with `arch`'s chip, under a name that doesn't change. */
export function latestDiskImageOf(arch: string): string {
  return `Ember-mac-${arch}.dmg`;
}

function numbersOf(version: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a version like 1.2.3`);
  return version.split(".").map(Number);
}
