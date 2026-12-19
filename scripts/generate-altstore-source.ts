#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import JSZip from "jszip";
// plist is CommonJS; Node cannot load its named exports from an ES module.
import Plist from "plist";

export const IOS_SOURCE_NAME = ":3 Code";
export const IOS_SOURCE_IDENTIFIER = "cc.southbag.colon3code.source";
export const IOS_BUNDLE_IDENTIFIER = "cc.southbag.colon3code";
export const IOS_ICON_URL =
  "https://raw.githubusercontent.com/gnahiak2/colon3code/main/assets/prod/black-ios-1024.png";

const IOS_RELEASES_URL = "https://github.com/gnahiak2/colon3code/releases";
const EXEMPT_ENTITLEMENTS = new Set([
  "application-identifier",
  "com.apple.developer.team-identifier",
]);
const BINARY_PLIST_EPOCH_MS = 978_307_200_000;

export class AltStoreSourceValidationError extends Schema.TaggedError<AltStoreSourceValidationError>()(
  "AltStoreSourceValidationError",
  { message: Schema.String },
) {}

const isAltStoreSourceValidationError = Schema.is(AltStoreSourceValidationError);

export class AltStoreSourceFileError extends Schema.TaggedError<AltStoreSourceFileError>()(
  "AltStoreSourceFileError",
  {
    operation: Schema.Literals(["read", "write"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} '${this.filePath}'.`;
  }
}

export interface IosAppMetadata {
  readonly bundleIdentifier: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly minOSVersion: string;
  readonly size: number;
  readonly entitlements: ReadonlyArray<string>;
  readonly privacy: Readonly<Record<string, string>>;
}

const AltStoreSourceVersionSchema = Schema.Struct({
  version: Schema.String,
  buildVersion: Schema.String,
  date: Schema.String,
  downloadURL: Schema.String,
  size: Schema.Number,
  minOSVersion: Schema.String,
});

const AltStoreSourceAppSchema = Schema.Struct({
  name: Schema.String,
  bundleIdentifier: Schema.String,
  developerName: Schema.String,
  subtitle: Schema.String,
  localizedDescription: Schema.String,
  iconURL: Schema.String,
  versions: Schema.Array(AltStoreSourceVersionSchema),
  appPermissions: Schema.Struct({
    entitlements: Schema.Array(Schema.String),
    privacy: Schema.Record(Schema.String, Schema.String),
  }),
});

const AltStoreSourceDocumentSchema = Schema.Struct({
  name: Schema.String,
  identifier: Schema.String,
  subtitle: Schema.String,
  description: Schema.String,
  iconURL: Schema.String,
  apps: Schema.Array(AltStoreSourceAppSchema),
});

export type AltStoreSourceDocument = typeof AltStoreSourceDocumentSchema.Type;

const encodeAltStoreSourceDocument = Schema.encodeEffect(
  fromJsonStringPretty(AltStoreSourceDocumentSchema),
);

function validationError(message: string): never {
  throw new AltStoreSourceValidationError({ message });
}

function toValidationError(cause: unknown, fallbackMessage: string): AltStoreSourceValidationError {
  return isAltStoreSourceValidationError(cause)
    ? cause
    : new AltStoreSourceValidationError({
        message: `${fallbackMessage}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
}

function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return validationError(`${context} must be a plist dictionary.`);
  }
  return value as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    return validationError(`${context} is missing a non-empty '${key}' string.`);
  }
  return value;
}

function hasAsciiPrefix(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix.charCodeAt(index)) return false;
  }
  return true;
}

function readUInt(
  bytes: Uint8Array,
  offset: number,
  size: number,
  littleEndian: boolean,
  context: string,
): number {
  if (size < 1 || size > 8 || offset < 0 || offset + size > bytes.length) {
    return validationError(`${context}: truncated ${size}-byte integer at offset ${offset}.`);
  }
  let value = 0n;
  for (let index = 0; index < size; index += 1) {
    const byteIndex = littleEndian ? offset + size - 1 - index : offset + index;
    value = (value << 8n) | BigInt(bytes[byteIndex]!);
  }
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {
    return validationError(`${context}: integer at offset ${offset} is too large.`);
  }
  return result;
}

function parseBinaryPlist(bytes: Uint8Array, context: string): unknown {
  if (bytes.length < 8 + 32 || !hasAsciiPrefix(bytes, "bplist00")) {
    return validationError(`${context}: not a binary plist.`);
  }
  const trailerOffset = bytes.length - 32;
  const offsetSize = bytes[trailerOffset + 6]!;
  const objectRefSize = bytes[trailerOffset + 7]!;
  if (offsetSize < 1 || offsetSize > 8 || objectRefSize < 1 || objectRefSize > 8) {
    return validationError(`${context}: invalid binary plist trailer.`);
  }
  const objectCount = readUInt(bytes, trailerOffset + 8, 8, false, context);
  const topObject = readUInt(bytes, trailerOffset + 16, 8, false, context);
  const offsetTableOffset = readUInt(bytes, trailerOffset + 24, 8, false, context);
  if (objectCount < 1 || topObject >= objectCount) {
    return validationError(`${context}: invalid binary plist object table.`);
  }
  if (offsetTableOffset < 8 || offsetTableOffset + objectCount * offsetSize > trailerOffset) {
    return validationError(`${context}: binary plist offset table is out of bounds.`);
  }

  const objectOffsets = new Array<number>(objectCount);
  for (let index = 0; index < objectCount; index += 1) {
    objectOffsets[index] = readUInt(
      bytes,
      offsetTableOffset + index * offsetSize,
      offsetSize,
      false,
      context,
    );
  }

  const cache = new Map<number, unknown>();
  const inProgress = new Set<number>();

  const readObject = (objectIndex: number): unknown => {
    if (objectIndex < 0 || objectIndex >= objectCount) {
      return validationError(`${context}: binary plist object reference is out of range.`);
    }
    const cached = cache.get(objectIndex);
    if (cached !== undefined || cache.has(objectIndex)) return cached;
    if (inProgress.has(objectIndex)) {
      return validationError(`${context}: binary plist contains a reference cycle.`);
    }
    const objectOffset = objectOffsets[objectIndex]!;
    if (objectOffset < 8 || objectOffset >= trailerOffset) {
      return validationError(`${context}: binary plist object offset is out of bounds.`);
    }

    inProgress.add(objectIndex);
    try {
      const marker = bytes[objectOffset]!;
      const type = marker >> 4;
      const info = marker & 0x0f;
      let cursor = objectOffset + 1;

      const readLength = (): number => {
        if (info !== 0x0f) return info;
        const intMarker = bytes[cursor];
        if (intMarker === undefined || intMarker >> 4 !== 0x1) {
          return validationError(`${context}: invalid binary plist length encoding.`);
        }
        const intSize = 1 << (intMarker & 0x0f);
        const length = readUInt(bytes, cursor + 1, intSize, false, context);
        cursor += 1 + intSize;
        return length;
      };

      let value: unknown;
      switch (type) {
        case 0x0: {
          if (marker === 0x00 || marker === 0x0f) value = null;
          else if (marker === 0x08) value = false;
          else if (marker === 0x09) value = true;
          else
            return validationError(
              `${context}: unsupported binary plist marker 0x${marker.toString(16)}.`,
            );
          break;
        }
        case 0x1: {
          if (info > 4) {
            return validationError(`${context}: unsupported binary plist integer width.`);
          }
          const intSize = 1 << info;
          if (cursor + intSize > bytes.length) {
            return validationError(`${context}: truncated binary plist integer.`);
          }
          const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, intSize);
          switch (intSize) {
            case 1:
              value = view.getUint8(0);
              break;
            case 2:
              value = view.getUint16(0, false);
              break;
            case 4:
              value = view.getUint32(0, false);
              break;
            case 8:
              value = Number(view.getBigInt64(0, false));
              break;
            default:
              return validationError(`${context}: unsupported binary plist integer width.`);
          }
          cursor += intSize;
          break;
        }
        case 0x2: {
          if (info !== 2 && info !== 3) {
            return validationError(`${context}: unsupported binary plist real width.`);
          }
          const realSize = 1 << info;
          if (cursor + realSize > bytes.length) {
            return validationError(`${context}: truncated binary plist real.`);
          }
          const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, realSize);
          value = info === 2 ? view.getFloat32(0, false) : view.getFloat64(0, false);
          cursor += realSize;
          break;
        }
        case 0x3: {
          if (cursor + 8 > bytes.length) {
            return validationError(`${context}: truncated binary plist date.`);
          }
          const seconds = new DataView(bytes.buffer, bytes.byteOffset + cursor, 8).getFloat64(
            0,
            false,
          );
          value = DateTime.formatIso(DateTime.makeUnsafe(BINARY_PLIST_EPOCH_MS + seconds * 1000));
          cursor += 8;
          break;
        }
        case 0x4: {
          const length = readLength();
          if (cursor + length > bytes.length) {
            return validationError(`${context}: truncated binary plist data.`);
          }
          value = bytes.slice(cursor, cursor + length);
          cursor += length;
          break;
        }
        case 0x5: {
          const length = readLength();
          if (cursor + length > bytes.length) {
            return validationError(`${context}: truncated binary plist ASCII string.`);
          }
          let text = "";
          for (let index = 0; index < length; index += 1) {
            text += String.fromCharCode(bytes[cursor + index]!);
          }
          value = text;
          cursor += length;
          break;
        }
        case 0x6: {
          const length = readLength();
          const byteLength = length * 2;
          if (cursor + byteLength > bytes.length) {
            return validationError(`${context}: truncated binary plist UTF-16 string.`);
          }
          value = new TextDecoder("utf-16be").decode(bytes.subarray(cursor, cursor + byteLength));
          cursor += byteLength;
          break;
        }
        case 0x8: {
          const uidSize = info + 1;
          value = readUInt(bytes, cursor, uidSize, false, context);
          cursor += uidSize;
          break;
        }
        case 0xa:
        case 0xc: {
          const count = readLength();
          const items: unknown[] = [];
          for (let index = 0; index < count; index += 1) {
            const ref = readUInt(bytes, cursor, objectRefSize, false, context);
            cursor += objectRefSize;
            items.push(readObject(ref));
          }
          value = items;
          break;
        }
        case 0xd: {
          const count = readLength();
          const keys: string[] = [];
          for (let index = 0; index < count; index += 1) {
            const ref = readUInt(bytes, cursor, objectRefSize, false, context);
            cursor += objectRefSize;
            const key = readObject(ref);
            if (typeof key !== "string") {
              return validationError(`${context}: binary plist dictionary key is not a string.`);
            }
            keys.push(key);
          }
          const dictionary: Record<string, unknown> = {};
          for (const key of keys) {
            const ref = readUInt(bytes, cursor, objectRefSize, false, context);
            cursor += objectRefSize;
            dictionary[key] = readObject(ref);
          }
          value = dictionary;
          break;
        }
        default:
          return validationError(
            `${context}: unsupported binary plist marker 0x${marker.toString(16)}.`,
          );
      }

      cache.set(objectIndex, value);
      return value;
    } finally {
      inProgress.delete(objectIndex);
    }
  };

  return readObject(topObject);
}

function parsePlistBytes(bytes: Uint8Array, context: string): unknown {
  if (hasAsciiPrefix(bytes, "bplist00")) return parseBinaryPlist(bytes, context);
  const text = new TextDecoder().decode(bytes);
  try {
    return Plist.parse(text);
  } catch (cause) {
    return validationError(
      `${context}: failed to parse XML plist: ${cause instanceof Error ? cause.message : String(cause)}.`,
    );
  }
}

function readCodeSignatureEntitlements(
  machoBytes: Uint8Array,
  signatureOffset: number,
  signatureSize: number,
  context: string,
): ReadonlyArray<string> {
  if (
    signatureSize < 12 ||
    signatureOffset < 0 ||
    signatureOffset + signatureSize > machoBytes.length
  ) {
    return validationError(`${context}: invalid code signature bounds.`);
  }
  const view = new DataView(
    machoBytes.buffer,
    machoBytes.byteOffset + signatureOffset,
    signatureSize,
  );
  const magic = view.getUint32(0, false);
  if (magic !== 0xfade0cc0) {
    return validationError(`${context}: unsupported code signature magic 0x${magic.toString(16)}.`);
  }
  const count = view.getUint32(4, false);
  if (8 + count * 8 > signatureSize) {
    return validationError(`${context}: code signature index is out of bounds.`);
  }

  let entitlementsPlist: Uint8Array | undefined;
  let hasDerEntitlements = false;
  for (let index = 0; index < count; index += 1) {
    const slotType = view.getUint32(8 + index * 8, false);
    const slotOffset = view.getUint32(8 + index * 8 + 4, false);
    if (slotOffset + 8 > signatureSize) {
      return validationError(`${context}: code signature blob is out of bounds.`);
    }
    if (slotType === 5) {
      const blobMagic = view.getUint32(slotOffset, false);
      const blobLength = view.getUint32(slotOffset + 4, false);
      if (blobMagic !== 0xfade7171 || blobLength < 8 || slotOffset + blobLength > signatureSize) {
        return validationError(`${context}: invalid entitlements blob in code signature.`);
      }
      entitlementsPlist = machoBytes.subarray(
        signatureOffset + slotOffset + 8,
        signatureOffset + slotOffset + blobLength,
      );
    } else if (slotType === 7) {
      hasDerEntitlements = true;
    }
  }

  if (!entitlementsPlist) {
    if (hasDerEntitlements) {
      return validationError(`${context}: DER-only entitlements are not supported.`);
    }
    return [];
  }

  const parsed = parsePlistBytes(entitlementsPlist, `${context} entitlements`);
  const record = requireRecord(parsed, `${context} entitlements`);
  return Object.keys(record)
    .filter((key) => !EXEMPT_ENTITLEMENTS.has(key))
    .toSorted();
}

function readThinMachOEntitlements(machoBytes: Uint8Array, context: string): ReadonlyArray<string> {
  if (machoBytes.length < 32) {
    return validationError(`${context}: binary is too small to be Mach-O.`);
  }
  const view = new DataView(machoBytes.buffer, machoBytes.byteOffset, machoBytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0xfeedfacf) {
    return validationError(`${context}: unsupported Mach-O magic 0x${magic.toString(16)}.`);
  }
  const commandCount = view.getUint32(16, true);
  let cursor = 32;
  let signature: { readonly offset: number; readonly size: number } | undefined;
  for (let index = 0; index < commandCount; index += 1) {
    if (cursor + 8 > machoBytes.length) {
      return validationError(`${context}: truncated Mach-O load command.`);
    }
    const command = view.getUint32(cursor, true);
    const commandSize = view.getUint32(cursor + 4, true);
    if (commandSize < 8 || cursor + commandSize > machoBytes.length) {
      return validationError(`${context}: invalid Mach-O load command size.`);
    }
    if (command === 0x1d) {
      if (commandSize < 16) {
        return validationError(`${context}: invalid Mach-O code signature command.`);
      }
      signature = {
        offset: view.getUint32(cursor + 8, true),
        size: view.getUint32(cursor + 12, true),
      };
    }
    cursor += commandSize;
  }
  if (!signature) return [];
  return readCodeSignatureEntitlements(machoBytes, signature.offset, signature.size, context);
}

function readMachOEntitlements(bytes: Uint8Array, context: string): ReadonlyArray<string> {
  if (bytes.length < 4) {
    return validationError(`${context}: binary is too small to be Mach-O.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magicBE = view.getUint32(0, false);
  if (magicBE === 0xcafebabe) {
    const sliceCount = view.getUint32(4, false);
    if (4 + sliceCount * 20 > bytes.length) {
      return validationError(`${context}: truncated Mach-O universal header.`);
    }
    let chosen: { readonly offset: number; readonly size: number } | undefined;
    for (let index = 0; index < sliceCount; index += 1) {
      const entryOffset = 8 + index * 20;
      const cpuType = view.getUint32(entryOffset, false);
      const sliceOffset = view.getUint32(entryOffset + 8, false);
      const sliceSize = view.getUint32(entryOffset + 12, false);
      if (sliceOffset + sliceSize > bytes.length) {
        return validationError(`${context}: Mach-O universal slice is out of bounds.`);
      }
      if (chosen === undefined || cpuType === 0x0100000c) {
        chosen = { offset: sliceOffset, size: sliceSize };
        if (cpuType === 0x0100000c) break;
      }
    }
    if (!chosen) return validationError(`${context}: Mach-O universal binary has no slices.`);
    return readThinMachOEntitlements(
      bytes.slice(chosen.offset, chosen.offset + chosen.size),
      context,
    );
  }
  const magicLE = view.getUint32(0, true);
  if (magicLE === 0xfeedfacf) {
    return readThinMachOEntitlements(bytes, context);
  }
  return validationError(`${context}: unsupported executable format.`);
}

function readPrivacyDescriptions(
  info: Record<string, unknown>,
  context: string,
): Readonly<Record<string, string>> {
  const privacy: Record<string, string> = {};
  const entries = Object.entries(info)
    .filter(([key]) => key.startsWith("NS") && key.endsWith("UsageDescription"))
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [key, value] of entries) {
    if (typeof value !== "string" || value.length === 0) {
      return validationError(`${context}: '${key}' must be a non-empty string.`);
    }
    privacy[key] = value;
  }
  return privacy;
}

export function iosIpaDownloadUrl(version: string): string {
  return `${IOS_RELEASES_URL}/download/t3-code-release-${version}/colon3-code-${version}-ios-unsigned.ipa`;
}

export const readIosIpaMetadata = Effect.fn("readIosIpaMetadata")(function* (
  ipaPathArg: string,
  expectedVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ipaPath = path.resolve(ipaPathArg);
  const expectedFileName = `colon3-code-${expectedVersion}-ios-unsigned.ipa`;
  if (path.basename(ipaPath) !== expectedFileName) {
    return yield* new AltStoreSourceValidationError({
      message: `Expected the IPA file to be named '${expectedFileName}', got '${path.basename(ipaPath)}'.`,
    });
  }

  const ipaBytes = yield* fs.readFile(ipaPath).pipe(
    Effect.mapError(
      (cause) =>
        new AltStoreSourceFileError({
          operation: "read",
          filePath: ipaPath,
          cause,
        }),
    ),
  );

  const zip = yield* Effect.tryPromise({
    try: () => JSZip.loadAsync(ipaBytes),
    catch: (cause) => toValidationError(cause, `'${ipaPath}' is not a readable zip archive`),
  });

  const appInfoPaths = Object.keys(zip.files).filter(
    (name) => zip.files[name]?.dir !== true && /^Payload\/[^/]+\.app\/Info\.plist$/.test(name),
  );
  if (appInfoPaths.length !== 1) {
    return yield* new AltStoreSourceValidationError({
      message: `Expected exactly one Payload/<name>.app/Info.plist in '${ipaPath}', found ${appInfoPaths.length}.`,
    });
  }
  const appInfoPath = appInfoPaths[0]!;
  const appFolder = appInfoPath.split("/")[1]!;
  const appPrefix = `Payload/${appFolder}/`;
  const pluginEntries = Object.keys(zip.files).filter(
    (name) => name.startsWith(`${appPrefix}PlugIns/`) && zip.files[name]?.dir !== true,
  );
  if (pluginEntries.length > 0) {
    return yield* new AltStoreSourceValidationError({
      message: `Embedded app extensions are not supported by this source generator: ${pluginEntries.join(", ")}.`,
    });
  }

  const infoFile = zip.file(appInfoPath);
  if (!infoFile) {
    return yield* new AltStoreSourceValidationError({
      message: `Missing '${appInfoPath}' in '${ipaPath}'.`,
    });
  }
  const infoBytes = yield* Effect.tryPromise({
    try: () => infoFile.async("uint8array"),
    catch: (cause) => toValidationError(cause, `Failed to read '${appInfoPath}' from '${ipaPath}'`),
  });
  const info = yield* Effect.try({
    try: () => requireRecord(parsePlistBytes(infoBytes, appInfoPath), appInfoPath),
    catch: (cause) => toValidationError(cause, `Failed to parse '${appInfoPath}'`),
  });

  const bundleIdentifier = requireString(info, "CFBundleIdentifier", appInfoPath);
  if (bundleIdentifier !== IOS_BUNDLE_IDENTIFIER) {
    return yield* new AltStoreSourceValidationError({
      message: `Bundle identifier is '${bundleIdentifier}', expected '${IOS_BUNDLE_IDENTIFIER}'.`,
    });
  }
  const version = requireString(info, "CFBundleShortVersionString", appInfoPath);
  if (version !== expectedVersion) {
    return yield* new AltStoreSourceValidationError({
      message: `IPA version is '${version}', expected '${expectedVersion}'.`,
    });
  }
  const buildVersion = requireString(info, "CFBundleVersion", appInfoPath);
  const minOSVersion = requireString(info, "MinimumOSVersion", appInfoPath);
  const executable = requireString(info, "CFBundleExecutable", appInfoPath);
  const privacy = yield* Effect.try({
    try: () => readPrivacyDescriptions(info, appInfoPath),
    catch: (cause) =>
      toValidationError(cause, `Failed to read privacy descriptions from '${appInfoPath}'`),
  });

  const executablePath = `${appPrefix}${executable}`;
  const executableFile = zip.file(executablePath);
  if (!executableFile) {
    return yield* new AltStoreSourceValidationError({
      message: `Missing app executable '${executablePath}' in '${ipaPath}'.`,
    });
  }
  const executableBytes = yield* Effect.tryPromise({
    try: () => executableFile.async("uint8array"),
    catch: (cause) =>
      toValidationError(cause, `Failed to read '${executablePath}' from '${ipaPath}'`),
  });
  const entitlements = yield* Effect.try({
    try: () => readMachOEntitlements(executableBytes, executablePath),
    catch: (cause) => toValidationError(cause, `Failed to inspect '${executablePath}'`),
  });

  return {
    bundleIdentifier,
    version,
    buildVersion,
    minOSVersion,
    size: ipaBytes.byteLength,
    entitlements,
    privacy,
  } satisfies IosAppMetadata;
});

export function buildAltStoreSourceDocument(
  metadata: IosAppMetadata,
  date: string,
): AltStoreSourceDocument {
  return {
    name: IOS_SOURCE_NAME,
    identifier: IOS_SOURCE_IDENTIFIER,
    subtitle: "Unsigned iOS builds of :3 Code",
    description: "Sideload :3 Code on iOS with AltStore or SideStore.",
    iconURL: IOS_ICON_URL,
    apps: [
      {
        name: IOS_SOURCE_NAME,
        bundleIdentifier: metadata.bundleIdentifier,
        developerName: "gnahiak2",
        subtitle: "Remote control for your coding agents",
        localizedDescription:
          "Connect to your :3 Code server and control coding agents from your iPhone or iPad.",
        iconURL: IOS_ICON_URL,
        versions: [
          {
            version: metadata.version,
            buildVersion: metadata.buildVersion,
            date,
            downloadURL: iosIpaDownloadUrl(metadata.version),
            size: metadata.size,
            minOSVersion: metadata.minOSVersion,
          },
        ],
        appPermissions: {
          entitlements: metadata.entitlements,
          privacy: metadata.privacy,
        },
      },
    ],
  };
}

export const generateAltStoreSource = Effect.fn("generateAltStoreSource")(function* (
  ipaPath: string,
  version: string,
  outputPathArg: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const metadata = yield* readIosIpaMetadata(ipaPath, version);
  const date = DateTime.formatIso(yield* DateTime.now);
  const document = buildAltStoreSourceDocument(metadata, date);
  const outputPath = path.resolve(outputPathArg);
  yield* fs.makeDirectory(path.dirname(outputPath), { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new AltStoreSourceFileError({
          operation: "write",
          filePath: path.dirname(outputPath),
          cause,
        }),
    ),
  );
  const serialized = yield* encodeAltStoreSourceDocument(document).pipe(
    Effect.mapError(
      (cause) =>
        new AltStoreSourceFileError({
          operation: "write",
          filePath: outputPath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(outputPath, `${serialized}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new AltStoreSourceFileError({
          operation: "write",
          filePath: outputPath,
          cause,
        }),
    ),
  );
  return document;
});

const VersionSchema = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/));

export const generateAltStoreSourceCommand = Command.make(
  "generate-altstore-source",
  {
    ipa: Flag.String("ipa").pipe(
      Flag.withDescription("Path to the unsigned iOS .ipa built for the release."),
    ),
    version: Flag.String("version").pipe(
      Flag.withSchema(VersionSchema),
      Flag.withDescription("Release version the IPA must contain."),
    ),
    output: Flag.String("output").pipe(
      Flag.withDescription("Path to write the AltStore/SideStore source JSON to."),
      Flag.withDefault("altstore-source.json"),
    ),
  },
  ({ ipa, version, output }) =>
    generateAltStoreSource(ipa, version, output).pipe(
      Effect.tap((document) =>
        Console.log(
          `Wrote AltStore source for :3 Code ${document.apps[0]?.versions[0]?.version ?? version}.`,
        ),
      ),
      Effect.asVoid,
    ),
).pipe(
  Command.withDescription("Generate the AltStore/SideStore source feed from an unsigned iOS IPA."),
);

if (import.meta.main) {
  Command.run(generateAltStoreSourceCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
