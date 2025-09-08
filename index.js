const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

let _sasscCmd = null;
function getSassc() {
  if (_sasscCmd) return _sasscCmd;
  const cmd = process.env.SASSC_PATH || 'sassc';
  const res = spawnSync(cmd, ['-v'], { encoding: 'utf8' });
  if (res.status === 0) { _sasscCmd = cmd; return cmd; }
  const hint = process.platform === 'darwin' ? 'brew install sassc' : 'sudo apt install sassc';
  const msg = res.error ? res.error.message : (res.stderr || res.stdout || 'sassc not found');
  const e = new Error(`sassc CLI not found. Install it first:\n  ${hint}\nDetail: ${msg}`);
  e.code = 'SASSC_NOT_FOUND';
  throw e;
}

function toStyle(s) {
  const ok = new Set(['nested','expanded','compact','compressed']);
  return ok.has(s) ? s : 'nested';
}

function stripSourceMappingURL(cssText) {
  // removes /*# sourceMappingURL=... */ (last occurrence if present)
  return cssText.replace(/\n?\/\*#\s*sourceMappingURL=.*?\*\/\s*$/s, '');
}

function extractInlineMapFromCss(cssText) {
  const m = cssText.match(/\/\*#\s*sourceMappingURL=data:application\/json;(?:charset=[^;]+;)?base64,([A-Za-z0-9+/=]+)\s*\*\//);
  if (!m) return null;
  try { return Buffer.from(m[1], 'base64'); } catch { return null; }
}

async function ensureSourcesContent(mapBuf, baseDir, includePaths = []) {
  try {
    const map = JSON.parse(String(mapBuf));
    if (Array.isArray(map.sourcesContent) && map.sourcesContent.length === map.sources?.length) {
      return Buffer.from(JSON.stringify(map));
    }
    const out = { ...map };
    out.sourcesContent = await Promise.all((map.sources || []).map(async (src) => {
      const tryPaths = [];
      if (path.isAbsolute(src)) tryPaths.push(src);
      if (baseDir) tryPaths.push(path.resolve(baseDir, src));
      for (const p of includePaths) tryPaths.push(path.resolve(p, src));
      for (const p of tryPaths) {
        try { return await fsp.readFile(p, 'utf8'); } catch {}
      }
      return null;
    }));
    return Buffer.from(JSON.stringify(out));
  } catch {
    return mapBuf; // best-effort only
  }
}

function normalizeIncludedFilesFromMap(mapBuf, baseDir) {
  try {
    const map = JSON.parse(String(mapBuf));
    return (map.sources || []).map(s => {
      if (path.isAbsolute(s)) return s;
      return baseDir ? path.resolve(baseDir, s) : s;
    });
  } catch {
    return [];
  }
}

function render(options, cb) {
  const p = (async () => {
    const {
      file,
      data,
      includePaths = [],
      outputStyle,
      sourceMap = false,         // boolean or string (path)
      outFile,                   // string; used to compute output names
      sourceMapContents = false,
      omitSourceMapUrl = false,
      sourceMapEmbed = false,
      indentedSyntax = false,
      importer,                  // ignored (sassc cannot use JS importers)
      precision,
      sourceMapRoot,             // optional string
    } = options || {};

    if (!file && typeof data !== 'string') {
      throw new Error('Provide either options.file or options.data');
    }

    const exe = getSassc();
    const args = [];

    includePaths.filter(Boolean).forEach(dir => { args.push('-I', dir); });
    if (typeof precision === 'number' && Number.isFinite(precision)) {
      args.push('-p', String(precision));
    }
    args.push('-t', toStyle(outputStyle));

    const usingStdin = !file;
    if (usingStdin) {
      args.push('-s'); // read from stdin
      if (indentedSyntax) args.push('-a'); // .sass syntax
    }

    const wantSourceMap = !!sourceMap || typeof sourceMap === 'string';
    const wantInline = !!sourceMapEmbed && !omitSourceMapUrl;

    // sassc requires a filename when -m is used; compile into a unique work dir
    // so concurrent renders never share on-disk targets.
    const workDir = wantSourceMap
      ? await fsp.mkdtemp(path.join(os.tmpdir(), 'sassc-run-'))
      : null;
    // If -m is not used, we can stream via stdout.
    const tmpDir = wantSourceMap && !outFile ? await fsp.mkdtemp(path.join(os.tmpdir(), 'sassc-')) : null;
    const defaultCssPath = tmpDir ? path.join(tmpDir, 'out.css') : null;

    // Caller-visible names (for comment + map.file), but we never write there.
    const targetCssName = outFile
      ? (outFile.endsWith('.map') ? path.basename(outFile.slice(0, -4)) : path.basename(outFile))
      : 'out.css';
    const targetMapName = (typeof sourceMap === 'string')
      ? path.basename(sourceMap)
      : `${targetCssName}.map`;

    const start = Date.now();

    let cssBuf = null;
    let mapBuf = null;

    if (wantSourceMap) {
      args.push('-m');

      // Real file path used only inside unique workDir
      const cssPath = path.join(workDir || os.tmpdir(), 'out.css');

      const fullArgs = file ? args.concat([file, cssPath]) : args.concat([cssPath]);
      //console.log(exe, fullArgs.join(" "));
      const child = spawn(exe, fullArgs, { stdio: ['pipe', 'inherit', 'pipe'] });
      if (!usingStdin) child.stdin.end();

      const stdinBuf = usingStdin ? Buffer.from(data || '', 'utf8') : null;
      let stderr = '';
      child.stderr.on('data', c => { stderr += String(c); });

      const done = new Promise((resolve, reject) => {
        child.on('close', async code => {
          try {
            if (code !== 0) return reject(new Error(stderr || `sassc exit ${code}`));

            // Read CSS and external map from the isolated workDir
            let cssText = await fsp.readFile(cssPath, 'utf8');

            const actualMapPath = cssPath + '.map';
            try { mapBuf = await fsp.readFile(actualMapPath); } catch (e) {
              return reject(new Error(`Expected sourcemap at ${actualMapPath} but couldn’t read it: ${e.message}`));
            }

            // If we’re going to inline or omit the link, strip original comment now.
            if (omitSourceMapUrl || wantInline) {
              cssText = stripSourceMappingURL(cssText);
            } else {
              // Keep external comment, but point it to the *target* file name
              const stripped = stripSourceMappingURL(cssText);
              cssText = `${stripped}\n/*# sourceMappingURL=${targetMapName} */\n`;
            }

            // Optionally tweak map.file and sourceRoot; add sourcesContent if requested
            try {
              const m = JSON.parse(String(mapBuf));
              m.file = targetCssName;
              if (sourceMapRoot) m.sourceRoot = sourceMapRoot;
              mapBuf = Buffer.from(JSON.stringify(m));
            } catch {}

            if (sourceMapContents) {
              const baseDir = file ? path.dirname(file) : process.cwd();
              mapBuf = await ensureSourcesContent(mapBuf, baseDir, includePaths);
            }

            cssBuf = Buffer.from(cssText, 'utf8');
            resolve();
          } catch (e) {
            reject(e);
          } finally {
            // Cleanup
            if (workDir) { try { await fsp.rm(workDir, { recursive: true, force: true }); } catch {} }
            if (tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {} }
          }
        });
      });

      if (stdinBuf) child.stdin.end(stdinBuf);
      await done;

    } else {
      // No sourcemap → we can stream CSS from stdout
      const fullArgs = file ? args.concat([file]) : args.slice(); // stdout
      //console.log(exe, fullArgs.join(" "));
      const child = spawn(exe, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      if (!usingStdin) child.stdin.end();

      const stdinBuf = usingStdin ? Buffer.from(data || '', 'utf8') : null;
      let out = Buffer.alloc(0), err = '';
      child.stdout.on('data', c => { out = Buffer.concat([out, c]); });
      child.stderr.on('data', c => { err += String(c); });

      const done = new Promise((resolve, reject) => {
        child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `sassc exit ${code}`)));
      });

      if (stdinBuf) child.stdin.end(stdinBuf);
      cssBuf = await done;
    }

    // Compute stats.includedFiles using the (possibly tweaked) map, else fallback
    let includedFiles = [];
    if (mapBuf) {
      includedFiles = normalizeIncludedFilesFromMap(mapBuf, file ? path.dirname(file) : null);
    } else if (file) {
      includedFiles = [file];
    }

    // If caller asked to embed, append a data: URL comment now (after tweaks)
    if (wantSourceMap && wantInline && mapBuf && !omitSourceMapUrl) {
      const b64 = mapBuf.toString('base64');
      const comment = `\n/*# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64} */\n`;
      const currentCss = cssBuf ? cssBuf.toString('utf8') : '';
      cssBuf = Buffer.from(currentCss + comment, 'utf8');
    }

    const end = Date.now();
    return {
      css: Buffer.from(cssBuf || ''),
      map: mapBuf ? Buffer.from(mapBuf) : null,
      stats: {
        start, end, duration: end - start,
        entry: file || 'data',
        includedFiles
      }
    };
  })();

  if (typeof cb === 'function') p.then(r => cb(null, r), e => cb(e));
  else return p; // optional promise API
}

module.exports = { render, info: "node-sass\t9.0.0" };
