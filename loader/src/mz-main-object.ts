/**
 * MZ: the `main` object of js/main.js.
 *
 * The loader starts the game itself, without js/main.js. Plugins that hook its `main` object (DKTools starts up in
 * main.onEffekseerLoad) stopped with "main is not defined" and the game stayed black.
 */
export interface MainObject {
  /** Did a plugin hook the start (then it must run before the game loads its data)? */
  hooked(): boolean;
  /** Start the game the way js/main.js does. */
  start(): void;
}

export function installMainObject(runtime: Record<string, any>): MainObject {
  const run = () => { runtime.SceneManager.run(runtime.Scene_Boot); };
  const nothing = () => {};
  const main: Record<string, any> = {
    xhrSucceeded: true,
    loadCount: 0,
    numScripts: 0,
    error: null,
    isPathRandomized: () => false,
    onEffekseerLoad() {
      this.eraseLoadingSpinner();
      run();
    },
  };
  for (const name of [
    'run', 'showLoadingSpinner', 'eraseLoadingSpinner', 'testXhr', 'hookNwjsClose', 'loadMainScripts', 'onScriptLoad',
    'onScriptError', 'printError', 'onWindowLoad', 'onWindowError', 'initEffekseerRuntime', 'onEffekseerError',
  ]) main[name] = nothing;
  const stock = main.onEffekseerLoad;
  if (runtime.main === undefined) {
    Object.defineProperty(runtime, 'main', { value: main, configurable: true, enumerable: true, writable: true });
  }
  return {
    hooked: () => main.onEffekseerLoad !== stock,
    start: () => { main.onEffekseerLoad(); },
  };
}
