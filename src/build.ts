// The build, as the log, the status bar, --version and the daemons say it. The generated
// build-info.ts holds the version and the time; this is the one line the app builds from them,
// and the build info the kit's plugin runtime checks built-in plugin stamps against.
import { BUILD_TIME, BUILD_VERSION } from "./runtime/build-info.ts";
import { stampedBuild } from "./runtime/build-stamp.ts";
import { BuildInfo } from "./kit/runtime/build.ts";

export const BUILD_ID = BUILD_VERSION + " built " + BUILD_TIME;
export const BUILD = "lightcode " + BUILD_ID;

/** lightcode's build info for the plugin runtime. */
export class LightcodeBuild extends BuildInfo {
  version(): string {
    return BUILD_VERSION;
  }

  stamped(file: string): string {
    return stampedBuild(file);
  }
}
