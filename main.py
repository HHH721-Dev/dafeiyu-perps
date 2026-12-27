"""Sandbox entrypoint for predicted-perps-week-01 (Python 3.13, standard library only).

Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
Live trading runs on the entrant's own infrastructure with node/bot.mjs; this
sandbox runs with no network and env_secrets: false.
"""

import os
import shutil
import sys


def main() -> int:
    bot_dir = os.environ.get("MAKEFUN_BOT_DIR", "/bot")
    output_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    os.makedirs(output_dir, exist_ok=True)
    try:
        shutil.copyfile(
            os.path.join(bot_dir, "PREDICTED.json"),
            os.path.join(output_dir, "PREDICTED.json"),
        )
    except OSError as err:
        print(f"PREDICTED.json could not be copied from {bot_dir}: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
