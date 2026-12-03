import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  ROOT,
  collectFilesRecursive,
  escapeXml,
  formatDevTimestamp,
  formatIsoDate,
  readJson,
  setJsonVersionText,
} from './fsUtils.mjs';

const RELEASE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const UTF8_FLAG = 0x0800;
  const DOS_TIME = 0x0000;
  const DOS_DATE = 0x0021; // 1980-01-01

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawData = entry.data;
    const compressed = zlib.deflateRawSync(rawData);
    const useDeflate = compressed.length < rawData.length;
    const payload = useDeflate ? compressed : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function parseReleaseVersion(version) {
  const m = RELEASE_VERSION_RE.exec(String(version ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareReleaseVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Local test builds: next patch + `-dev.<timestamp>`, so each build sorts above the last release and below the next one. */
function computeDevVersion(releaseVersion, date = new Date()) {
  const parts = parseReleaseVersion(releaseVersion);
  if (!parts) {
    throw new Error(`Source version "${releaseVersion}" must be a plain x.y.z release version.`);
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}-dev.${formatDevTimestamp(date)}`;
}

export function cmdReleasePrepare(nextVersion) {
  const next = parseReleaseVersion(nextVersion);
  if (!next) {
    console.error('Usage: node tools/cli.mjs release:prepare <x.y.z>  (plain release version, no pre-release suffix)');
    process.exit(1);
  }
  const rootPkgPath = path.join(ROOT, 'package.json');
  const extPkgPath = path.join(ROOT, 'packages', 'extension', 'package.json');
  const current = readJson(extPkgPath).version;
  const currentParts = parseReleaseVersion(current);
  if (currentParts && compareReleaseVersions(next, currentParts) <= 0) {
    console.error(`release:prepare: ${nextVersion} must be greater than the current release ${current}.`);
    process.exit(1);
  }

  const changelogPath = path.join(ROOT, 'CHANGELOG.md');
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const eol = changelog.includes('\r\n') ? '\r\n' : '\n';
  if (changelog.includes(`## [${nextVersion}]`)) {
    console.error(`release:prepare: CHANGELOG.md already has a [${nextVersion}] section.`);
    process.exit(1);
  }
  const unreleasedRe = /^## \[Unreleased\][^\r\n]*\r?\n/m;
  if (!unreleasedRe.test(changelog)) {
    console.error('release:prepare: CHANGELOG.md needs a "## [Unreleased]" section with the release notes.');
    process.exit(1);
  }
  const nextChangelog = changelog.replace(
    unreleasedRe,
    `## [Unreleased]${eol}${eol}## [${nextVersion}] - ${formatIsoDate(new Date())}${eol}`,
  );

  for (const pkgPath of [rootPkgPath, extPkgPath]) {
    fs.writeFileSync(pkgPath, setJsonVersionText(fs.readFileSync(pkgPath, 'utf8'), nextVersion));
  }
  fs.writeFileSync(changelogPath, nextChangelog);
  console.log(`Prepared release ${nextVersion} (was ${current}). Review CHANGELOG.md, then commit "release: v${nextVersion}" and push tag v${nextVersion}.`);
}

export function cmdVerifyReleaseTag(tag) {
  const errors = [];
  const rootVersion = readJson(path.join(ROOT, 'package.json')).version;
  const extVersion = readJson(path.join(ROOT, 'packages', 'extension', 'package.json')).version;
  if (!parseReleaseVersion(extVersion)) {
    errors.push(`packages/extension/package.json version "${extVersion}" is not a plain x.y.z release version.`);
  }
  if (rootVersion !== extVersion) {
    errors.push(`Root package.json version "${rootVersion}" differs from packages/extension/package.json "${extVersion}".`);
  }
  if (tag !== undefined && tag !== `v${extVersion}`) {
    errors.push(`Tag "${tag}" does not match extension version "v${extVersion}".`);
  }
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  if (!changelog.includes(`## [${extVersion}]`)) {
    errors.push(`CHANGELOG.md has no "## [${extVersion}]" section.`);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`verify:release-tag: ${e}`);
    process.exit(1);
  }
  console.log(`Release version v${extVersion} verified${tag !== undefined ? ` against tag ${tag}` : ''}.`);
}

export function cmdPackageVsix({ dev = false } = {}) {
  const extDir = path.join(ROOT, 'packages', 'extension');
  const sourcePkgText = fs.readFileSync(path.join(extDir, 'package.json'), 'utf8');
  const pkg = JSON.parse(sourcePkgText);
  const packagedPkgText = dev ? setJsonVersionText(sourcePkgText, computeDevVersion(pkg.version)) : sourcePkgText;
  if (dev) {
    pkg.version = JSON.parse(packagedPkgText).version;
  } else if (!parseReleaseVersion(pkg.version)) {
    console.error(`Cannot package release VSIX; version "${pkg.version}" is not a plain x.y.z release version.`);
    process.exit(1);
  }

  const docPaths = {};
  const extraEntries = [];
  for (const docFile of ['README.md', 'CHANGELOG.md', 'LICENSE', 'language-configuration.json']) {
    const extDoc = path.join(extDir, docFile);
    const rootDoc = path.join(ROOT, docFile);
    const chosen = fs.existsSync(extDoc) ? extDoc : (fs.existsSync(rootDoc) ? rootDoc : null);
    if (chosen) {
      const zipPath = `extension/${docFile}`;
      docPaths[docFile] = zipPath;
      extraEntries.push({ name: zipPath, data: fs.readFileSync(chosen) });
    }
  }

  const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="map" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="cjs" ContentType="application/javascript" />
  <Default Extension="mjs" ContentType="application/javascript" />
  <Default Extension="sh" ContentType="application/x-sh" />
  <Default Extension="dll" ContentType="application/octet-stream" />
  <Default Extension="pdb" ContentType="application/octet-stream" />
  <Default Extension="exe" ContentType="application/octet-stream" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="xml" ContentType="text/xml" />
  <Default Extension="md" ContentType="text/plain" />
  <Default Extension="txt" ContentType="text/plain" />
  <Default Extension="png" ContentType="image/png" />
  <Default Extension="svg" ContentType="image/svg+xml" />${docPaths['LICENSE'] ? `\n  <Override PartName="/${docPaths['LICENSE']}" ContentType="text/plain" />` : ''}
</Types>`;

  const iconRel = pkg.icon ? String(pkg.icon).replace(/^\.\//, '') : '';
  const hasIcon = iconRel && fs.existsSync(path.join(extDir, iconRel));
  const tags = Array.isArray(pkg.keywords) ? pkg.keywords.map(escapeXml).join(',') : '';
  const categories = Array.isArray(pkg.categories) ? pkg.categories.map(escapeXml).join(',') : '';
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '');
  const engineVer = pkg.engines?.vscode ?? '^1.90.0';

  const manifestAssets = [
    `    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />`,
    hasIcon ? `    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${escapeXml(iconRel)}" Addressable="true" />` : '',
    docPaths['README.md'] ? `    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="${docPaths['README.md']}" Addressable="true" />` : '',
    docPaths['CHANGELOG.md'] ? `    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="${docPaths['CHANGELOG.md']}" Addressable="true" />` : '',
    docPaths['LICENSE'] ? `    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="${docPaths['LICENSE']}" Addressable="true" />` : '',
  ].filter(Boolean).join('\n');

  const manifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher || 'unitybrain')}" />
    <DisplayName>${escapeXml(pkg.displayName || 'UnityBrain')}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description || '')}</Description>${tags ? `\n    <Tags>${tags}</Tags>` : ''}${categories ? `\n    <Categories>${categories}</Categories>` : ''}${docPaths['LICENSE'] ? `\n    <License>${docPaths['LICENSE']}</License>` : ''}
    <GalleryFlags>Public</GalleryFlags>${hasIcon ? `\n    <Icon>extension/${escapeXml(iconRel)}</Icon>` : ''}
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(engineVer)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />${repoUrl ? `\n      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escapeXml(repoUrl)}" />\n      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${escapeXml(repoUrl)}" />` : ''}
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
${manifestAssets}
  </Assets>
</PackageManifest>`;

  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: 'extension.vsixmanifest', data: Buffer.from(manifestXml, 'utf8') },
    { name: 'extension/package.json', data: Buffer.from(packagedPkgText, 'utf8') },
    ...extraEntries,
  ];

  for (const folder of ['dist', 'resources', 'syntaxes', 'snippets', 'bin']) {
    collectFilesRecursive(
      path.join(extDir, folder),
      `extension/${folder}`,
      entries,
      (_full, name) => !name.endsWith('.map') && !name.endsWith('.pdb') && name !== '.DS_Store' && name !== 'Thumbs.db',
    );
  }

  const requiredSuffixes = [
    'extension/package.json',
    'extension/dist/extension.cjs',
    'extension/dist/shader-lsp/server.cjs',
    'extension/bin/daemon/UnityBrain.Daemon.dll',
    'extension/bin/daemon/UnityBrain.Daemon.runtimeconfig.json',
    'extension/resources/unity-api.json',
  ];

  const entrySet = new Set(entries.map((e) => e.name));
  const missing = requiredSuffixes.filter((req) => !entrySet.has(req));
  if (missing.length > 0) {
    console.error('Cannot package VSIX; missing required artifacts:', missing.join(', '));
    process.exit(1);
  }

  const zipBuf = createZipBuffer(entries);
  const outDir = dev ? path.join(ROOT, 'dist', 'dev') : path.join(ROOT, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  for (const existingFile of fs.readdirSync(outDir)) {
    if (existingFile.startsWith(`${pkg.name}-`) && existingFile.endsWith('.vsix')) {
      fs.rmSync(path.join(outDir, existingFile), { force: true });
    }
  }
  const vsixPath = path.join(outDir, `${pkg.name}-${pkg.version}.vsix`);
  fs.writeFileSync(vsixPath, zipBuf);
  console.log(`Packaged ${vsixPath} (${entries.length} entries, ${zipBuf.length} bytes)`);
}
