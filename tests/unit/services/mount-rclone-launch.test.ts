import { describe, expect, test } from "bun:test";
import { getRcloneLaunch } from "../../../src/services/mount";

describe("rclone launch mode", () => {
  test("never combines --rc with --daemon", () => {
    const launch = getRcloneLaunch(["mount", "rd:", "/mnt/rd", "--rc", "--rc-addr=127.0.0.1:5579"]);
    expect(launch.args).not.toContain("--daemon");
    expect(launch.detached).toBe(true);
  });

  test("daemonises mounts without remote control", () => {
    const launch = getRcloneLaunch(["mount", "rd:", "/mnt/rd"]);
    expect(launch.args).toContain("--daemon");
    expect(launch.detached).toBe(false);
  });
});
