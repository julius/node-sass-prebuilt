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
      return Buffer.from(JSON.stringify(map)); // already has contents
    }
    const out = { ...map };
    out.sourcesContent = await Promise.all((map.sources || []).map(async (src) => {
      // Try absolute, relative to baseDir, then includePaths
      const tryPaths = [];
      if (path.isAbsolute(src)) tryPaths.push(src);
      if (baseDir) tryPaths.push(path.resolve(baseDir, src));
      for (const p of includePaths) tryPaths.push(path.resolve(p, src));
      for (const p of tryPaths) {
        try { return await fsp.readFile(p, 'utf8'); } catch {}
      }
      return null; // best effort
    }));
    return Buffer.from(JSON.stringify(out));
  } catch {
    return mapBuf; // don’t fail the build because of map surgery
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
      if (indentedSyntax) args.push('-a'); // treat stdin as .sass when requested
    }

    const wantSourceMap = !!sourceMap || typeof sourceMap === 'string';
    const wantInline = !!sourceMapEmbed && !omitSourceMapUrl; // inline only makes sense if we keep the comment

    // Where should CSS land (sassc *requires* an output filename when -m is used)
    // When outFile ends with .map, strip that for the CSS path.
    const tmpDir = wantSourceMap && !outFile ? await fsp.mkdtemp(path.join(os.tmpdir(), 'sassc-')) : null;
    const defaultCssPath = tmpDir ? path.join(tmpDir, 'out.css') : null;

    let cssPath = outFile
      ? (outFile.endsWith('.map') ? outFile.slice(0, -4) : outFile)
      : (defaultCssPath || null);

    // If user didn’t give any path and we’re not generating a map, sassc can write to stdout.
    // In that case, we won’t pass an OUTPUT filename and will read from stdout instead.
    const mustWriteFile = wantSourceMap;

    if (wantSourceMap) {
      // Be compatible with sassc variants that treat -m as a boolean (no value).
      // We’ll manage the comment (omit/inline) in JS.
      args.push('-m');
    }

    const start = Date.now();

    let cssBuf = null;
    let mapBuf = null;

    if (mustWriteFile) {
      if (!cssPath) {
        cssPath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'sassc-')), 'out.css');
      }

      const fullArgs = file ? args.concat([file, cssPath]) : args.concat([cssPath]);
      //console.log(exe, fullArgs.join(" "));
      const child = spawn(exe, fullArgs, { stdio: ['pipe', 'inherit', 'pipe'] });

      const stdinBuf = usingStdin ? Buffer.from(data || '', 'utf8') : null;
      let stderr = '';
      child.stderr.on('data', c => { stderr += String(c); });

      const done = new Promise((resolve, reject) => {
        child.on('close', async code => {
          try {
            if (code !== 0) return reject(new Error(stderr || `sassc exit ${code}`));
            let cssText = await fsp.readFile(cssPath, 'utf8');

            if (wantSourceMap) {
              // External map: read <cssPath>.map (sassc writes here)
              const actualMapPath = cssPath + '.map';
              try { mapBuf = await fsp.readFile(actualMapPath); } catch (e) {
                throw new Error(`Expected sourcemap at ${actualMapPath} but couldn’t read it: ${e.message}`);
              }
              // If we’re going to inline it or omit the link, strip the original comment now.
              if (omitSourceMapUrl || wantInline) {
                cssText = stripSourceMappingURL(cssText);
              }
            }

            cssBuf = Buffer.from(cssText, 'utf8');
            resolve();
          } catch (e) { reject(e); }
          finally {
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

    // Post-process map for sourceMapContents/sourceMapRoot and compute stats.includedFiles
    let includedFiles = [];
    if (mapBuf) {
      if (sourceMapRoot) {
        try {
          const m = JSON.parse(String(mapBuf));
          m.sourceRoot = sourceMapRoot;
          mapBuf = Buffer.from(JSON.stringify(m));
        } catch {}
      }
      if (sourceMapContents) {
        const baseDir = file ? path.dirname(file) : process.cwd();
        mapBuf = await ensureSourcesContent(mapBuf, baseDir, includePaths);
      }
      includedFiles = normalizeIncludedFilesFromMap(mapBuf, file ? path.dirname(file) : null);
    } else if (file) {
      includedFiles = [file];
    }

    // If caller asked to embed, append a data: URL comment now (after we’ve possibly tweaked the map).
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
