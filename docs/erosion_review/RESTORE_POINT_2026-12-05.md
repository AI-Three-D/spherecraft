# Erosion lab restore point, 5 December 2026

This checkpoint preserves the experimental lab and its current game-side
changes before a change of approach. It is not a production-ready teacher.
The original temporary candidate fields were lost before this checkpoint;
see [the recovery record](RECOVERY_2026-11-30.md).

The repository commit contains the lab source, scripts, reports, visual
comparisons, and current tracked code changes. The user's previously staged
image deletions remain staged separately and are not part of this commit.
The Python virtual environment and Node dependencies are intentionally not
committed; recreate them from the repository's dependency files.

The larger experimental data are outside Git at
`../spherecraft-erosion-data/rebuilt-2026-11-30`. A fresh archive is at
`../spherecraft-erosion-restore-2026-12-05.tar.gz`. The archive and working
copy are on the same physical disk; they do not constitute an independent
backup. Copy both the repository and this archive to another disk or service
to protect against disk loss.

The archive passed `gzip -t`; its SHA-256 is
`5461f62860ab3263d5bfa8e160daebd0aa569fdae4eba63ab636dd159245184a`.
