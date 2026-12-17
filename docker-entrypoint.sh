#!/usr/bin/env bash

set -euo pipefail
shopt -s inherit_errexit

# Load secrets to environment
if [ -d /run/secrets ]; then
    for secret_file_path in /run/secrets/*; do
        [ ! -f "${secret_file_path}" ] && continue
        secret_key=$(basename "${secret_file_path}")
        # Checked here because export's own error message would print the secret value.
        if [[ ! "${secret_key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
            printf 'Secret file name is not a valid environment variable name: %s\n' "${secret_key}" >&2
            exit 1
        fi

        secret_value=$(cat "${secret_file_path}")
        export "${secret_key}"="${secret_value}"
    done
fi

# Run the app
exec bun run ./index.js
