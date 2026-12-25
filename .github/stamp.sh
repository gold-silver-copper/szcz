#!/bin/sh
# Puts the version in the address of every kernel file. The CDN keeps .js and
# .css for hours, and a new page must never run with old scripts.
set -eu
v=$1
sed -i -E "s#(\./kernel/[a-z]+\.(js|css))\"#\1?v=$v\"#" index.html
sed -i -E "s#(from '\./[a-z]+\.js)'#\1?v=$v'#; s#'\./sw\.js'#'./sw.js?v=$v'#" kernel/*.js
! grep -nE "(from '\./[a-z]+\.js'|'\./sw\.js'|\./kernel/[a-z]+\.(js|css)\")" index.html kernel/*.js
