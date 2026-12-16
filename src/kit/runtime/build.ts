// The build a running binary is and the stamp a built-in plugin folder carries: the kit checks
// whether the two agree without knowing the app's stamp's name or where its build id comes from.
// The app subclasses this over its generated build info and stamp reader.

/** What the runtime needs of the app's build: its version and the build a plugin file's folder was written for. */
export abstract class BuildInfo {
  /** This binary's build id. */
  abstract version(): string;

  /** The build `file`'s folder was written for ("" when it has no stamp). */
  abstract stamped(file: string): string;

  /** Whether `file` is a built-in plugin from a build other than this binary's. */
  fromOther(file: string): boolean {
    const build = this.stamped(file);
    return build.length > 0 && build !== this.version();
  }
}

/** A build with no version and no stamps: every file is this build's. */
export class NoBuildInfo extends BuildInfo {
  version(): string {
    return "";
  }

  stamped(_file: string): string {
    return "";
  }
}
