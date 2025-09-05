# node-sass via sassc
Avoids stupid building issues, node-gyp crap. Provides the real libsass implementation that is used by node-sass.

## How it works
**node-sass:** compiles libsass and binds to it - breaks a lot, needs new versions for new node-js versions, and EOL now.

**node-sass-prebuilt:** uses prebuilt sassc, which is a cli tool for libsass. https://github.com/sass/sassc

Currently prebuilt versions not provided. Expects you to install sassc globally via `brew install sassc` or `apt install sassc`


## Limitations
Not a full reimplementation of the node-sass interface. Just the stuff I need, which is the render function with certain params. But it should be trivial for you or ChatGPT to extend it with whatever missing interface you need.


## Usage with esbuild-plugin-sass
Add this at the beginning of your build script to patch the sass plugin. Tested with esbuild-plugin-sass@0.5.2

```js
replaceLines({
    filePath: 'node_modules/esbuild-plugin-sass/index.js',
    lineOriginal: `const sass = require("sass");`,
    lineReplace: `const sass = require("node-sass-prebuilt");`,
});

function replaceLines({ filePath, lineOriginal, lineReplace }) {
    const linesOriginal = fs.readFileSync(filePath, { encoding: 'utf-8' }).split('\n');
    const lines = linesOriginal.map((line) => {
        if (line == lineOriginal) return lineReplace;
        return line;
    });
    fs.writeFileSync(filePath, lines.join('\n'));
}
```
