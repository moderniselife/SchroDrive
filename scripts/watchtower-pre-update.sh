#!/bin/sh
# Watchtower pre-update hook. Exit code 75 tells Watchtower to skip this
# update and try again on its next check, so SchroDrive is never restarted
# while someone is watching or Plex is scanning.
# Needs: watchtower --enable-lifecycle-hooks, and on the schrodrive service:
#   labels:
#     - com.centurylinklabs.watchtower.lifecycle.pre-update=/app/scripts/watchtower-pre-update.sh
curl -sf -m 20 "http://127.0.0.1:${PORT:-8978}/api/update-safe" >/dev/null && exit 0
# SchroDrive not answering at all: let the update go ahead (it may fix it)
curl -s -m 5 -o /dev/null "http://127.0.0.1:${PORT:-8978}/health" || exit 0
echo "SchroDrive is busy (playback or Plex scan); postponing update"
exit 75
