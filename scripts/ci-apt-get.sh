#!/usr/bin/env bash
set -euo pipefail

# The hosted runner adds unrelated feeds (Chrome, Microsoft) that can fail independently.
# Use the image's signed Ubuntu sources and mirrors without removing any runner configuration.
sources=/etc/apt/sources.list.d/ubuntu.sources
test -s "$sources"
apt=(sudo apt-get -o Acquire::Retries=3 -o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=-)
"${apt[@]}" update
"${apt[@]}" install -y "$@"
