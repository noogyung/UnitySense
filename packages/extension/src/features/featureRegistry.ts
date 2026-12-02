/**
 * Lifecycle contract for a feature module or managed resource registered with {@link FeatureRegistry}.
 */
export interface UnitySenseFeatureModule {
  readonly id: string;
  dispose(): void;
}

/**
 * Central registry for UnitySense feature modules and disposables.
 * Disposes registered entries in reverse registration order with per-module error isolation.
 */
export class FeatureRegistry {
  private readonly modules: UnitySenseFeatureModule[] = [];

  /** Registers a feature module for lifecycle management. */
  public register(module: UnitySenseFeatureModule): void {
    this.modules.push(module);
  }

  /** Wraps a single VS Code-compatible disposable as a named feature module. */
  public registerDisposable(id: string, disposable: { dispose(): void }): void {
    this.register({
      id,
      dispose: () => disposable.dispose(),
    });
  }

  /** Registers a group of disposables under a single feature ID, disposed in reverse order. */
  public registerGroup(id: string, disposables: readonly { dispose(): void }[]): void {
    this.register({
      id,
      dispose: () => {
        for (let i = disposables.length - 1; i >= 0; i -= 1) {
          try {
            disposables[i]?.dispose();
          } catch {
            // Ignore individual disposal failures during teardown
          }
        }
      },
    });
  }

  /** Returns the IDs of all currently registered feature modules in registration order. */
  public listIds(): string[] {
    return this.modules.map((module) => module.id);
  }

  /** Disposes all registered modules in reverse order, isolating any individual errors. */
  public disposeAll(): void {
    while (this.modules.length > 0) {
      const module = this.modules.pop();
      if (!module) continue;
      try {
        module.dispose();
      } catch {
        // Ignore individual disposal failures during teardown
      }
    }
  }
}
