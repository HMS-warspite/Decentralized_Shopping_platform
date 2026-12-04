#!/usr/bin/env bash
#
# ShadowBazaar — Phase 2 circuit build & trusted setup.
#
# Pipeline:
#   1. Ensure a circom >= 2.1 binary exists (use PATH, else download the
#      prebuilt release for the current OS/arch into packages/circuits/bin/).
#   2. Compile src/AnonymousReview.circom -> .r1cs / .wasm / .sym, passing the
#      circomlib search path on the command line (`-l node_modules`) so the
#      circuit sources never hardcode "../node_modules/...".
#   3. Local Powers of Tau (bn128, 2^POT_POWER) + Groth16 phase-2 setup.
#   4. Export verification_key.json and a Solidity verifier with pragma ^0.8.24.
#   5. Publish artifacts for the frontend (/public/zk) and the contracts package.
#
# PORTABILITY NOTES (why the script is written this way)
#   * It `cd`s into the package directory and then uses ONLY relative paths.
#     On Windows/Git-Bash, absolute paths look like /d/coding/... which the
#     native circom.exe / node.exe cannot open. Relative paths sidestep that.
#   * `sed -i` is not portable (BSD sed needs `-i ''`), so the pragma rewrite
#     goes through a temp file instead.
#   * The Groth16 setup is CACHED, keyed on a hash of the generated .r1cs plus
#     the ptau power. snarkjs mixes fresh system randomness into every
#     contribution even when `-e` is supplied, so the zkey can never be
#     byte-reproducible; caching is what keeps repeated builds from rewriting
#     Groth16Verifier.sol on every run. Touch the circuit and it regenerates.
#
#   !! SECURITY: this is a LOCAL single-party ceremony. Whoever runs it holds
#   !! the toxic waste, so it is only safe for a local demo chain. A production
#   !! deployment MUST run a real multi-party ceremony (e.g. the public
#   !! powers-of-tau) and discard every contributor's entropy.
#
# Usage:
#   bash scripts/compile_and_setup.sh
#   POT_POWER=15 bash scripts/compile_and_setup.sh
#   FORCE_PTAU=1 FORCE_SETUP=1 bash scripts/compile_and_setup.sh
#
set -euo pipefail

# ---------------------------------------------------------------------------
# Paths — resolve once, then work in relative space.
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PKG_DIR}"

CIRCUIT="AnonymousReview"
CIRCOM_VERSION="${CIRCOM_VERSION:-2.1.9}"
POT_POWER="${POT_POWER:-14}"
PTAU_ENTROPY="${PTAU_ENTROPY:-shadowbazaar-dev-phase2-ptau-entropy-not-for-production}"
ZKEY_ENTROPY="${ZKEY_ENTROPY:-shadowbazaar-dev-phase2-zkey-contribution-not-for-production}"
FORCE_PTAU="${FORCE_PTAU:-0}"
FORCE_SETUP="${FORCE_SETUP:-0}"

BUILD_DIR="build"
ARTIFACTS_DIR="artifacts"
CONTRACTS_DIR="../../packages/contracts/contracts"
BIN_DIR="bin"

# The authoritative, git-tracked artifact triple plus the stamp that ties it to
# the circuit. Everything else under build/ is throwaway.
AUTHORITATIVE_WASM="${ARTIFACTS_DIR}/${CIRCUIT}.wasm"
AUTHORITATIVE_ZKEY="${ARTIFACTS_DIR}/${CIRCUIT}_final.zkey"
AUTHORITATIVE_VKEY="${ARTIFACTS_DIR}/verification_key.json"
SETUP_STAMP="${ARTIFACTS_DIR}/.setup.stamp"
VERIFIER_FILE="${CONTRACTS_DIR}/Groth16Verifier.sol"

# Set to 1 by setup_groth16() when the committed setup is reused, so the
# verifier and verification key are left byte-for-byte untouched.
SETUP_REUSED="0"

mkdir -p "${BUILD_DIR}" "${ARTIFACTS_DIR}" "${BIN_DIR}" "${CONTRACTS_DIR}"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. Toolchain: locate or provision circom
# ---------------------------------------------------------------------------
detect_platform() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"

  case "${os}" in
    Linux)                    OS="linux" ;;
    Darwin)                   OS="macos" ;;
    MINGW*|MSYS*|CYGWIN*)     OS="windows" ;;
    *) fail "unsupported operating system: ${os}" ;;
  esac

  case "${arch}" in
    x86_64|amd64)   ARCH="amd64" ;;
    arm64|aarch64)  ARCH="arm64" ;;
    *) fail "unsupported CPU architecture: ${arch}" ;;
  esac
}

# Map OS/arch -> the asset name published on the circom GitHub release.
circom_asset() {
  case "${OS}-${ARCH}" in
    linux-amd64)   echo "circom-linux-amd64" ;;
    macos-amd64)   echo "circom-macos-amd64" ;;
    # circom 2.1.x publishes no arm64 macOS binary; the amd64 build runs under
    # Rosetta 2. Emit a warning so the user knows why.
    macos-arm64)   echo "circom-macos-amd64" ;;
    windows-amd64) echo "circom-windows-amd64.exe" ;;
    *) return 1 ;;
  esac
}

circom_version_ok() {
  local bin="$1" version major minor
  version="$("${bin}" --version 2>/dev/null | sed -nE 's/.* ([0-9]+\.[0-9]+\.[0-9]+).*/\1/p' | head -n1)" || return 1
  [ -n "${version}" ] || return 1
  major="${version%%.*}"
  minor="${version#*.}"
  minor="${minor%%.*}"
  if [ "${major}" -gt 2 ]; then return 0; fi
  if [ "${major}" -eq 2 ] && [ "${minor}" -ge 1 ]; then return 0; fi
  return 1
}

ensure_circom() {
  detect_platform
  local suffix="" asset

  if [ "${OS}" = "windows" ]; then suffix=".exe"; fi
  CIRCOM_BIN="${BIN_DIR}/circom${suffix}"

  # Prefer an already-provisioned local binary.
  if [ -x "${CIRCOM_BIN}" ] && circom_version_ok "${CIRCOM_BIN}"; then
    log "circom: using local ${CIRCOM_BIN} ($("${CIRCOM_BIN}" --version | head -n1))"
    return
  fi

  # Otherwise honour a compatible circom already on PATH.
  if command -v circom >/dev/null 2>&1 && circom_version_ok "$(command -v circom)"; then
    CIRCOM_BIN="$(command -v circom)"
    log "circom: using ${CIRCOM_BIN} from PATH ($("${CIRCOM_BIN}" --version | head -n1))"
    return
  fi

  asset="$(circom_asset)" || fail "no prebuilt circom ${CIRCOM_VERSION} for ${OS}/${ARCH}; install Rust and run 'cargo install --git https://github.com/iden3/circom --tag v${CIRCOM_VERSION}', then re-run (or set CIRCOM_BIN)"
  [ "${OS}-${ARCH}" = "macos-arm64" ] && printf '\033[1;33mWARNING: no native arm64 circom build; downloading the amd64 binary (requires Rosetta 2).\033[0m\n'

  local url="https://github.com/iden3/circom/releases/download/v${CIRCOM_VERSION}/${asset}"
  log "circom: downloading ${asset} (v${CIRCOM_VERSION})"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "${url}" -o "${CIRCOM_BIN}" || fail "download failed: ${url}"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "${url}" -O "${CIRCOM_BIN}" || fail "download failed: ${url}"
  else
    fail "neither curl nor wget is available to download circom"
  fi

  chmod +x "${CIRCOM_BIN}"
  circom_version_ok "${CIRCOM_BIN}" || fail "downloaded circom is not runnable or too old"
  log "circom: ready at ${CIRCOM_BIN} ($("${CIRCOM_BIN}" --version | head -n1))"
}

# snarkjs is invoked through node so we do not depend on a global install or on
# the pnpm shim being on PATH.
snarkjs() { node node_modules/snarkjs/build/cli.cjs "$@"; }

# ---------------------------------------------------------------------------
# 2. Compile the circuit
# ---------------------------------------------------------------------------
compile_circuit() {
  log "compiling src/${CIRCUIT}.circom (depth 16)"
  # -l node_modules gives the compiler the library search path, so the .circom
  # files can use clean "circomlib/circuits/..." includes.
  "${CIRCOM_BIN}" "src/${CIRCUIT}.circom" \
    --r1cs --wasm --sym \
    -l node_modules \
    -o "${BUILD_DIR}"

  log "constraint system"
  snarkjs r1cs info "${BUILD_DIR}/${CIRCUIT}.r1cs"
}

# ---------------------------------------------------------------------------
# 3. Powers of Tau (phase 1) — cached across runs
# ---------------------------------------------------------------------------
setup_ptau() {
  local ptau_final="${BUILD_DIR}/pot${POT_POWER}_final.ptau"

  if [ -f "${ptau_final}" ] && [ "${FORCE_PTAU}" != "1" ]; then
    log "powers of tau: reusing ${ptau_final} (FORCE_PTAU=1 to regenerate)"
    return
  fi

  log "powers of tau: new bn128 ceremony, 2^${POT_POWER} constraints"
  snarkjs powersoftau new bn128 "${POT_POWER}" "${BUILD_DIR}/pot${POT_POWER}_0000.ptau" -v

  log "powers of tau: contribute entropy"
  snarkjs powersoftau contribute \
    "${BUILD_DIR}/pot${POT_POWER}_0000.ptau" \
    "${BUILD_DIR}/pot${POT_POWER}_0001.ptau" \
    --name="ShadowBazaar Phase 2 (dev)" \
    -e="${PTAU_ENTROPY}" -v

  log "powers of tau: prepare phase 2"
  snarkjs powersoftau prepare phase2 \
    "${BUILD_DIR}/pot${POT_POWER}_0001.ptau" \
    "${ptau_final}" -v
}

# ---------------------------------------------------------------------------
# 4. Groth16 setup + verification key + Solidity verifier
# ---------------------------------------------------------------------------

# Portable file hash: node is guaranteed to be available (snarkjs runs on it),
# whereas md5sum/shasum differ between Git-Bash, Linux and macOS.
hash_file() {
  node -e '
    const { createHash } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(
      createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"),
    );
  ' "$1"
}

# Copy only when the bytes actually differ, so a no-op rebuild leaves the
# working tree clean (important now that artifacts/ is git-tracked).
copy_if_changed() {
  local src="$1" dst="$2"
  if [ -f "${dst}" ] && cmp -s "${src}" "${dst}"; then
    return 0
  fi
  cp "${src}" "${dst}"
}

setup_groth16() {
  local zkey_initial="${BUILD_DIR}/${CIRCUIT}_0000.zkey"
  local zkey_build="${BUILD_DIR}/${CIRCUIT}_final.zkey"
  local r1cs_hash expected_stamp

  r1cs_hash="$(hash_file "${BUILD_DIR}/${CIRCUIT}.r1cs")"
  expected_stamp="${r1cs_hash} pot=${POT_POWER}"

  # Reuse the committed setup when the circuit (r1cs) is unchanged AND the whole
  # authoritative triple is present. This is what keeps a fresh clone from
  # rewriting Groth16Verifier.sol and drifting away from a live deployment.
  if [ "${FORCE_SETUP}" != "1" ] \
     && [ -f "${SETUP_STAMP}" ] \
     && [ -f "${AUTHORITATIVE_ZKEY}" ] \
     && [ -f "${AUTHORITATIVE_VKEY}" ] \
     && [ -f "${VERIFIER_FILE}" ] \
     && [ "$(cat "${SETUP_STAMP}")" = "${expected_stamp}" ]; then
    log "groth16: authoritative setup matches this circuit — reusing it (verifier untouched)"
    SETUP_REUSED="1"
    return
  fi

  log "groth16: circuit-specific setup"
  snarkjs groth16 setup \
    "${BUILD_DIR}/${CIRCUIT}.r1cs" \
    "${BUILD_DIR}/pot${POT_POWER}_final.ptau" \
    "${zkey_build}"

  log "groth16: phase-2 contribution"
  snarkjs zkey contribute \
    "${zkey_initial}" \
    "${zkey_build}" \
    --name="ShadowBazaar Phase 2 contribution (dev)" \
    -e="${ZKEY_ENTROPY}" -v

  log "groth16: export verification key"
  snarkjs zkey export verificationkey "${zkey_build}" "${BUILD_DIR}/verification_key.json"

  log "groth16: export Solidity verifier -> ${VERIFIER_FILE}"
  snarkjs zkey export solidityverifier "${zkey_build}" "${VERIFIER_FILE}"

  # Publish the new authoritative triple and re-stamp it.
  copy_if_changed "${zkey_build}" "${AUTHORITATIVE_ZKEY}"
  copy_if_changed "${BUILD_DIR}/verification_key.json" "${AUTHORITATIVE_VKEY}"
  printf '%s' "${expected_stamp}" > "${SETUP_STAMP}"

  SETUP_REUSED="0"
}

# ---------------------------------------------------------------------------
# 5. Normalise the generated verifier
# ---------------------------------------------------------------------------
# snarkjs emits `pragma solidity >=0.7.0 <0.9.0;`. The contracts package targets
# 0.8.24 with viaIR, so rewrite the pragma explicitly (portable, no `sed -i`).
normalise_verifier() {
  local file="${VERIFIER_FILE}"
  [ -f "${file}" ] || fail "expected generated verifier at ${file}"

  # When the committed setup was reused, the verifier on disk is already the one
  # that matches the committed zkey — rewriting it (even with identical bytes)
  # would touch the file and produce spurious diffs.
  if grep -q 'pragma solidity \^0.8.24;' "${file}"; then
    log "verifier: already normalised to ^0.8.24, left untouched"
    return
  fi

  local tmp
  tmp="$(mktemp)"
  sed -E 's|^pragma solidity[^;]*;|pragma solidity ^0.8.24;|' "${file}" > "${tmp}"
  mv "${tmp}" "${file}"

  grep -q 'pragma solidity \^0.8.24;' "${file}" || fail "failed to set pragma ^0.8.24 in ${file}"
  log "verifier: pragma set to ^0.8.24"
}

# ---------------------------------------------------------------------------
# 6. Publish artifacts
# ---------------------------------------------------------------------------
publish_artifacts() {
  # The witness generator is a pure function of the circuit, so it is refreshed
  # on every build. zkey / verification_key.json are only written when a new
  # setup ran (handled inside setup_groth16), which is what protects the
  # committed triple from being overwritten on a fresh clone.
  copy_if_changed "${BUILD_DIR}/${CIRCUIT}_js/${CIRCUIT}.wasm" "${AUTHORITATIVE_WASM}"

  log "authoritative artifacts"
  ls -lh "${ARTIFACTS_DIR}" | sed 's/^/    /'
  printf '    -> %s\n' "${VERIFIER_FILE}"
  printf '    frontend copies are produced by: pnpm --filter @shadow-bazaar/circuits sync-frontend\n'
}

# ---------------------------------------------------------------------------
main() {
  ensure_circom
  compile_circuit
  setup_ptau
  setup_groth16
  normalise_verifier
  publish_artifacts

  log "Phase 2 build complete"
}

main "$@"
