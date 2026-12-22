#!/bin/sh
# Managed by loom init. sha256:3f329cafcf659038d8b41eed213d980e013448d20cfbb8d65bfd7a57815edad6
# Installs this application from its GitHub releases: it downloads the binary for this platform,
# verifies it against the release's SHA256SUMS, moves it into place, and records the installation
# in install.json, so self-update may later replace the binary. Run it with --help for its usage.
#
# loom init renders this file. Each step is a function that the last line calls inside braces, so a
# download cut short anywhere, even within that line, runs nothing.

say() {
  printf '%s\n' "$app: $1" >&2
}

fail() {
  say "$1"
  exit 1
}

usage() {
  printf '%s\n' 'Usage: install.sh [--dir <directory>] [--unmanaged] [<version>]'
}

print_help() {
  printf '%s\n' "Install $app from the GitHub releases of $repository, verified against the release's SHA256SUMS." ''
  usage
  printf '%s\n' \
    '       install.sh --help' \
    '' \
    'Arguments:' \
    '  <version>          The release to install, such as 1.4.0, with or without a leading v.' \
    '                     By default, the latest release.' \
    '' \
    'Options:' \
    '  --dir <directory>  The absolute directory to install into. By default, $HOME/.local/bin.' \
    '  --unmanaged        Install a side copy: no installation record, PATH advice, or post-install command.' \
    '  -h, --help         Print this help.'
}

argument_error() {
  say "$1"
  say "$(usage)"
  exit 2
}

parse_arguments() {
  dir=
  dir_given=
  unmanaged=
  version=
  version_given=
  while [ $# -gt 0 ]; do
    case $1 in
      -h | --help)
        print_help
        exit 0
        ;;
      --unmanaged)
        unmanaged=1
        ;;
      --dir)
        [ $# -ge 2 ] || argument_error '--dir needs a directory.'
        case $2 in
          /*) ;;
          *) argument_error "--dir needs an absolute path, and \"$2\" is not one." ;;
        esac
        dir=$2
        dir_given=1
        shift
        ;;
      -*)
        argument_error "install.sh has no option $1."
        ;;
      *)
        [ -z "$version_given" ] || argument_error "install.sh takes one version, and $1 is a second one."
        version=${1#v}
        version_given=1
        case $version in
          '' | *[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.+-]*)
            argument_error "\"$1\" is not a version, which holds only letters, digits, ., -, and +."
            ;;
        esac
        ;;
    esac
    shift
  done
  [ -z "$unmanaged" ] || [ -n "$dir_given" ] || argument_error '--unmanaged needs --dir <directory>, the directory for the side copy.'
  while :; do
    case $dir in
      / | '') break ;;
      */) dir=${dir%/} ;;
      *) break ;;
    esac
  done
}

unsupported_platform() {
  fail "This platform, $os $arch, has no release asset. Run the installer on Linux or macOS on x64 or arm64."
}

detect_platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case $os in
    Darwin)
      case $arch in
        arm64) platform=darwin-arm64 ;;
        x86_64)
          if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || :)" = 1 ]; then
            platform=darwin-arm64
          else
            platform=darwin-x64
          fi
          ;;
        *) unsupported_platform ;;
      esac
      ;;
    Linux)
      case $arch in
        x86_64 | amd64) platform=linux-x64 ;;
        aarch64 | arm64) platform=linux-arm64 ;;
        *) unsupported_platform ;;
      esac
      if command -v ldd >/dev/null 2>&1; then
        case $(ldd --version 2>&1 || :) in
          *musl*) platform=$platform-musl ;;
        esac
      fi
      ;;
    *) unsupported_platform ;;
  esac
  asset=$app-$platform
}

is_gnu_wget() {
  case $(wget --version 2>/dev/null || :) in
    *'GNU Wget'*) return 0 ;;
  esac
  return 1
}

find_downloader() {
  if command -v curl >/dev/null 2>&1; then
    downloader=curl
  elif command -v wget >/dev/null 2>&1 && is_gnu_wget; then
    downloader=wget
  else
    fail 'Neither curl nor GNU Wget is installed. Install curl, then run the installer again.'
  fi
}

find_digest_tool() {
  if command -v sha256sum >/dev/null 2>&1; then
    digest_tool=sha256sum
  elif command -v shasum >/dev/null 2>&1; then
    digest_tool=shasum
  else
    fail 'Neither sha256sum nor shasum is installed. Install sha256sum from GNU coreutils, then run the installer again.'
  fi
}

check_install_directory() {
  if [ -z "$dir_given" ]; then
    case ${HOME:-} in
      /*) ;;
      *) fail 'HOME is not an absolute path. Set it to your home directory, then run the installer again.' ;;
    esac
    dir=$HOME/.local/bin
  fi
  target=${dir%/}/$app
  if [ -d "$target" ]; then
    fail "$target is a directory. Remove it, or choose another install directory with --dir."
  fi
  if [ -e "$dir" ] && [ ! -d "$dir" ]; then
    fail "$dir is not a directory. Remove it, or choose another install directory with --dir."
  fi
}

prepare_record() {
# $app is the application's name; $target is the installed binary's absolute path.
case $target in
  *[\"\\]* | *[[:cntrl:]]*) echo "$app: The install path holds a quote, a backslash, or a control character. Choose another install directory." >&2; exit 1 ;;
  /*) ;;
  *) echo "$app: The install path is not absolute. Choose an absolute install directory." >&2; exit 1 ;;
esac
case $(uname -s) in
  Darwin) home_needed=1; state="$HOME/Library/Application Support" ;;
  *) case ${XDG_STATE_HOME:-} in /*) home_needed=; state=$XDG_STATE_HOME ;; *) home_needed=1; state="$HOME/.local/state" ;; esac ;;
esac
if [ -n "$home_needed" ]; then
  case ${HOME:-} in /*) ;; *) echo "$app: HOME is not an absolute path. Set it to your home directory, then run the installer again." >&2; exit 1 ;; esac
fi
record="$state/$app/installation"
mkdir -p "$record" 2>/dev/null || { echo "$app: The installation record's directory $record cannot be created. Make it a directory you can write to, then run the installer again." >&2; exit 1; }
}

check_install_path() {
  case $target in
    *[\"\\]* | *[[:cntrl:]]*) echo "$app: The install path holds a quote, a backslash, or a control character. Choose another install directory." >&2; exit 1 ;;
  esac
}

# An unmanaged install must not replace the binary install.json records, whose digest would then
# name other bytes.
# The record directory below is resolved the way the installer records it.
# The directories are compared by physical path, not the files by -ef, because a symlink at
# <dir>/<name> is replaced by the rename and leaves the recorded binary alone.
check_unrecorded_target() {
  case $(uname -s) in
    Darwin) state="$HOME/Library/Application Support" ;;
    *) case ${XDG_STATE_HOME:-} in /*) state=$XDG_STATE_HOME ;; *) state="$HOME/.local/state" ;; esac ;;
  esac
  case $state in /*) ;; *) return 0 ;; esac
  record_file="$state/$app/installation/install.json"
  [ -f "$record_file" ] && [ -r "$record_file" ] || return 0
  recorded=
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      *'"path":"'*)
        recorded=${line#*'"path":"'}
        recorded=${recorded%%'"'*}
        ;;
    esac
  done <"$record_file" 2>/dev/null || :
  [ -n "$recorded" ] || return 0
  same=
  if [ "$recorded" = "$target" ]; then
    same=1
  elif [ "${recorded##*/}" = "$app" ] && [ -d "$dir" ]; then
    here=$(cd "$dir" 2>/dev/null && pwd -P) || here=
    there=$(cd "${recorded%/*}/" 2>/dev/null && pwd -P) || there=
    [ -n "$here" ] && [ "$here" = "$there" ] && same=1
  fi
  if [ -n "$same" ]; then
    argument_error "--unmanaged cannot install into $dir, which holds the installation that install.json records. Choose another directory for the side copy with --dir."
  fi
}

fetch() {
  if [ "$downloader" = curl ]; then
    curl --fail --location --silent --proto '=https' --proto-redir '=https' --tlsv1.2 "$1" >"$2" 2>/dev/null || download_failed "$1"
  else
    wget --quiet --secure-protocol=TLSv1_2 -O - "$1" >"$2" 2>/dev/null || download_failed "$1"
  fi
}

download_failed() {
  fail "Cannot download $1. Check your network connection and that the release exists, then run the installer again."
}

sha256_of() {
  if [ "$digest_tool" = sha256sum ]; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

read_listed_digest() {
  expected=
  while IFS= read -r line || [ -n "$line" ]; do
    hex=${line%% *}
    case $hex in
      *[!0123456789abcdef]*) continue ;;
    esac
    [ ${#hex} -eq 64 ] || continue
    if [ "$line" = "$hex  $asset" ] || [ "$line" = "$hex *$asset" ]; then
      if [ -n "$expected" ] && [ "$expected" != "$hex" ]; then
        fail "SHA256SUMS of $release_name of $repository lists $asset twice with different digests. Report it to the maintainers of $repository, or name another release."
      fi
      expected=$hex
    fi
  done <"$sums"
  if [ -z "$expected" ]; then
    fail "SHA256SUMS of $release_name of $repository lists no $asset. Name a release that publishes it, or install $app another way."
  fi
}

install_binary() {
  if [ -n "$version" ]; then
    base=https://github.com/$repository/releases/download/v$version
    release_name="release v$version"
  else
    base=https://github.com/$repository/releases/latest/download
    release_name='the latest release'
  fi
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir" 2>/dev/null || fail "Cannot create the install directory $dir. Choose a directory you can write to with --dir."
  fi
  sums=$(mktemp "$dir/.$app.sums.XXXXXX" 2>/dev/null) || fail "Cannot write to the install directory $dir. Choose a directory you can write to with --dir."
  download=$(mktemp "$dir/.$app.XXXXXX" 2>/dev/null) || fail "Cannot write to the install directory $dir. Choose a directory you can write to with --dir."
  say "Downloading $asset from $release_name of $repository."
  fetch "$base/SHA256SUMS" "$sums"
  read_listed_digest
  fetch "$base/$asset" "$download"
  actual=$(sha256_of "$download")
  if [ "${actual%% *}" != "$expected" ]; then
    fail "The download of $asset does not match its digest in SHA256SUMS. Run the installer again, and report it to the maintainers of $repository if it fails again."
  fi
  chmod 755 "$download"
  mv -f "$download" "$target"
  download=
}

write_record() {
# Once the verified binary is at $target:
if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum "$target"); else digest=$(shasum -a 256 "$target"); fi
staging=$(mktemp "$record/.install.json.XXXXXX")
printf '{"format":1,"method":"script","path":"%s","digest":"sha256:%s"}\n' "$target" "${digest%% *}" >"$staging"
mv -f "$staging" "$record/install.json"
}

advise_path() {
  case :$PATH: in
    *:"$dir":*) ;;
    *)
      say "$dir is not on PATH. Add it to your shell's PATH to run $app:"
      printf '  export PATH="%s:$PATH"\n' "$dir" >&2
      ;;
  esac
  found=$(command -v "$app" 2>/dev/null || :)
  case $found in
    /*)
      if [ "$found" != "$target" ]; then
        say "$found runs first on PATH. Remove it, or move $dir earlier on PATH."
      fi
      ;;
  esac
}

cleanup() {
  if [ -n "${download:-}" ]; then rm -f "$download"; fi
  if [ -n "${sums:-}" ]; then rm -f "$sums"; fi
  if [ -n "${staging:-}" ]; then rm -f "$staging"; fi
}

main() {
  set -e
  app='hugi'
  repository='dbtlr/hugi'
  download=
  sums=
  staging=
  trap cleanup EXIT
  trap 'cleanup; exit 1' HUP INT TERM
  parse_arguments "$@"
  detect_platform
  find_downloader
  find_digest_tool
  check_install_directory
  if [ -z "$unmanaged" ]; then
    prepare_record
  else
    check_install_path
    check_unrecorded_target
  fi
  install_binary
  if [ -z "$unmanaged" ]; then
    write_record
  fi
  say "Installed $target."
  if [ -z "$unmanaged" ]; then
    advise_path
  fi
}

{ main "$@"; }
