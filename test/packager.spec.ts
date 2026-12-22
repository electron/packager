import { packager } from '../src/packager.js';
import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { generateFinalBasename } from '../src/common.js';
import { getHostArch } from '@electron/get';
import { describe, expect, vi } from 'vitest';
import {
  computeExpectedDigest,
  generateNamePath,
  generateResourcesPath,
  it,
  parseHelperInfoPlist,
  parseInfoPlist,
  type PlistObject,
} from './utils.js';
import { OfficialArch, OfficialPlatform, Options } from '../src/types.js';
import { extractFile } from '@electron/asar';
import { createDownloadOpts, downloadElectronZip } from '../src/download.js';
import * as plist from 'plist';
import { filterCFBundleIdentifier, MacApp } from '../src/mac.js';

import { NtExecutable, NtExecutableResource, Resource } from 'resedit';

describe('packager', () => {
  it('cannot build apps where the name ends in "Helper"', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      name: 'Bad Helper',
    };

    await expect(packager(opts)).rejects.toThrowError(
      'Application names cannot end in " Helper" due to limitations on macOS',
    );
  });

  it('cannot build apps where the name is equal to "electron"', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      name: 'electron',
    };

    await expect(packager(opts)).rejects.toThrowError(
      'Application names cannot be set to "electron" due to limitations on macOS',
    );
  });

  it.for([
    {
      electronVersion: '0.0.1',
    },
    { platform: 'android' },
    { arch: 'z80' },
  ])('cannot build with invalid option %s', async (testOpts, { baseOpts }) => {
    const opts = {
      ...baseOpts,
      platform: 'linux', // required for electronVersion to fail
      arch: 'x64',
      ...testOpts,
    };

    // @ts-expect-error - we're passing invalid options in
    await expect(packager(opts)).rejects.toThrow(expect.any(Error));
  });

  it('packages with defaults', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
    };

    const defaultOpts = {
      arch: getHostArch() as OfficialArch,
      name: opts.name,
      platform: process.platform as OfficialPlatform,
    };

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);

    expect(paths[0]).toEqual(path.join(opts.out, generateFinalBasename(defaultOpts)));
    expect(fs.existsSync(paths[0])).toBe(true);

    const appPath = path.join(paths[0], generateNamePath(defaultOpts));
    const resourcesPath = path.join(paths[0], generateResourcesPath(defaultOpts));

    if (process.platform === 'darwin') {
      expect(appPath).toBeDirectory();
    } else {
      expect(appPath).toBeFile();
    }
    expect(fs.existsSync(resourcesPath)).toBe(true);

    // Doesn't package devDependencies
    expect(fs.existsSync(path.join(resourcesPath, 'app', 'node_modules', 'run-waterfall'))).toBe(
      false,
    );

    expect(fs.existsSync(path.join(resourcesPath, 'app.asar'))).toBe(true);
    expect(fs.existsSync(path.join(resourcesPath, 'default_app'))).toBe(false);
    expect(fs.existsSync(path.join(resourcesPath, 'default_app.asar'))).toBe(false);
  });

  it('can overwrite older packages', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
    };

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEqual(
      path.join(
        opts.out,
        generateFinalBasename({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
          arch: getHostArch() as OfficialArch,
        }),
      ),
    );
    // Create a dummy file to detect whether the output directory is replaced in subsequent runs
    const testPath = path.join(paths[0], 'test.txt');
    await fs.promises.writeFile(testPath, 'test');
    // Second run without overwrite should be skipped
    await packager(opts);
    expect(fs.existsSync(testPath)).toBe(true);
    // Third run with overwrite should replace the output directory
    await packager({ ...opts, overwrite: true });
    expect(fs.existsSync(testPath)).toBe(false);
  });

  it('defaults the out directory to the current working directory', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      out: undefined,
    };
    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEqual(
      path.join(
        process.cwd(),
        generateFinalBasename({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
          arch: getHostArch() as OfficialArch,
        }),
      ),
    );
    expect(paths[0]).toBeDirectory();
    await fs.promises.rm(paths[0], { recursive: true, force: true });
  });

  it('can package with platform/arch set', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      platform: 'linux',
      arch: 'x64',
    } as const;

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEqual(
      path.join(
        opts.out,
        generateFinalBasename({
          platform: opts.platform,
          arch: opts.arch,
          name: opts.name,
        }),
      ),
    );
  });

  it('can package with tmpdir disabled', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      tmpdir: false,
    } as const;
    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toBeDirectory();
  });

  // https://github.com/electron/packager/issues/1679
  it('can package with tmpdir disabled and the out dir inside the project dir', async ({
    baseOpts,
  }) => {
    const projectDir = path.join(baseOpts.tmpdir as string, 'project');
    await fs.promises.cp(baseOpts.dir, projectDir, { recursive: true });

    const opts = {
      ...baseOpts,
      dir: projectDir,
      out: path.join(projectDir, 'out'),
      tmpdir: false,
      asar: false,
      platform: 'linux',
      arch: 'x64',
    } as const;

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toBeDirectory();

    const appDir = path.join(paths[0], 'resources', 'app');
    expect(path.join(appDir, 'main.js')).toBeFile();
    // The out dir must not be copied into the packaged app
    expect(fs.existsSync(path.join(appDir, 'out'))).toBe(false);
  });

  it('preserves symlinks with derefSymlinks disabled', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      derefSymlinks: false,
      platform: 'linux',
      arch: 'x64',
      asar: false,
    } as const;

    const src = path.join(opts.dir, 'main.js');
    const dest = path.join(opts.dir, 'main-link.js');
    await fs.promises.symlink(src, dest);

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);

    const destLink = path.join(paths[0], 'resources', 'app', 'main-link.js');
    expect(destLink).toBeSymlink();

    await fs.promises.rm(dest, { force: true });
  });

  it('preserves relative symlink targets with derefSymlinks disabled', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      derefSymlinks: false,
      platform: 'linux',
      arch: 'x64',
      asar: false,
    } as const;

    const dest = path.join(opts.dir, 'main-relative-link.js');
    await fs.promises.symlink('main.js', dest);

    try {
      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const destLink = path.join(paths[0], 'resources', 'app', 'main-relative-link.js');
      expect(destLink).toBeSymlink();
      expect(await fs.promises.readlink(destLink)).toBe('main.js');
    } finally {
      await fs.promises.rm(dest, { force: true });
    }
  });

  it('preserves relative directory symlinks with derefSymlinks disabled', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      derefSymlinks: false,
      platform: 'linux',
      arch: 'x64',
      asar: false,
    } as const;

    // The link sorts before its target so fs.cp may reach it before the target dir exists
    const targetDir = path.join(opts.dir, 'z-relative-target');
    const link = path.join(opts.dir, 'a-relative-dir-link');
    await fs.promises.mkdir(targetDir);
    await fs.promises.writeFile(path.join(targetDir, 'file.txt'), '');
    await fs.promises.symlink('z-relative-target', link);

    try {
      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const destLink = path.join(paths[0], 'resources', 'app', 'a-relative-dir-link');
      expect(destLink).toBeSymlink();
      expect(await fs.promises.readlink(destLink)).toBe('z-relative-target');
      expect(await fs.promises.readdir(destLink)).toEqual(['file.txt']);
    } finally {
      await fs.promises.rm(link, { force: true });
      await fs.promises.rm(targetDir, { recursive: true, force: true });
    }
  });

  // FIXME: This flakes with ENOTEMPTY: directory not empty
  it.runIf(process.platform === 'darwin').skip(
    'can package for all target platforms at once',
    async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        all: true,
      };
      const paths = await packager(opts);
      const base = paths.map((p) => path.basename(p));
      expect(base).toMatchInlineSnapshot(`
        [
          "packagerTest-win32-ia32",
          "packagerTest-darwin-x64",
          "packagerTest-linux-x64",
          "packagerTest-mas-x64",
          "packagerTest-win32-x64",
          "packagerTest-linux-armv7l",
          "packagerTest-darwin-arm64",
          "packagerTest-linux-arm64",
          "packagerTest-mas-arm64",
          "packagerTest-win32-arm64",
          "packagerTest-darwin-universal",
          "packagerTest-mas-universal",
        ]
      `);
    },
  );

  it.runIf(process.platform !== 'darwin')(
    'can package for all target platforms at once (no universal on non-darwin)',
    async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        all: true,
      };
      const paths = await packager(opts);
      const base = paths.map((p) => path.basename(p));
      expect(base).toMatchInlineSnapshot(`
        [
          "packagerTest-win32-ia32",
          "packagerTest-darwin-x64",
          "packagerTest-linux-x64",
          "packagerTest-mas-x64",
          "packagerTest-win32-x64",
          "packagerTest-linux-armv7l",
          "packagerTest-darwin-arm64",
          "packagerTest-linux-arm64",
          "packagerTest-mas-arm64",
          "packagerTest-win32-arm64",
        ]
      `);
    },
  );

  describe.runIf(process.platform !== 'darwin')('asar integrity digest (non-darwin host)', () => {
    it('skips patching the Electron Framework binary so its ad-hoc signature stays valid', async ({
      baseOpts,
    }) => {
      const opts = {
        ...baseOpts,
        platform: 'darwin' as OfficialPlatform,
        arch: 'arm64' as OfficialArch,
        asar: true,
      };

      const [finalPath] = await packager(opts);
      // Read the concrete binary under Versions/A rather than through the
      // bundle's root-level `Electron Framework` symlink: on Windows hosts the
      // `Versions/Current` link in the extracted bundle is a file-type symlink
      // that cannot be traversed as a directory, so resolving the root symlink
      // fails with ENOENT.
      const frameworkPath = path.join(
        finalPath,
        `${opts.name}.app`,
        'Contents',
        'Frameworks',
        'Electron Framework.framework',
        'Versions',
        'A',
        'Electron Framework',
      );
      const binary = fs.readFileSync(frameworkPath);
      const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);

      const sentinelIndex = binary.indexOf(sentinel);
      expect(sentinelIndex).not.toBe(-1);
      // used must stay 0: the digest is skipped off-macOS because codesign
      // is unavailable to restore the framework signature the patch would
      // invalidate, and an unwritten slot fails open at runtime.
      expect(binary.readUInt8(sentinelIndex + sentinel.length)).toBe(0);
    });
  });

  describe('asar integrity digest opt-out', () => {
    it('short-circuits before any digest or re-sign work when asarIntegrityDigest is false', async ({
      baseOpts,
    }) => {
      const macApp = new MacApp(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { ...baseOpts, platform: 'darwin', arch: 'x64', asarIntegrityDigest: false } as any,
        '',
      );
      const setDigest = vi.spyOn(macApp, 'setIntegrityDigest');
      const resetSignature = vi.spyOn(macApp, 'resetFrameworkAdHocSignature');

      await macApp.applyIntegrityDigest();

      expect(setDigest).not.toHaveBeenCalled();
      expect(resetSignature).not.toHaveBeenCalled();
    });
  });

  describe.runIf(process.platform !== 'win32')('extraResource', () => {
    it('can package with extraResource string', async ({ baseOpts }) => {
      const extra1Base = 'data1.txt';
      const extra1Path = path.join(__dirname, 'fixtures', extra1Base);

      const opts = {
        ...baseOpts,
        extraResource: extra1Path,
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.readFileSync(extra1Path, 'utf8')).toEqual(
        fs.readFileSync(path.join(resourcesPath, extra1Base), 'utf8'),
      );
    });

    it('can package with extraResource array', async ({ baseOpts }) => {
      const extra1Base = 'data1.txt';
      const extra2Base = 'extrainfo.plist';
      const extra1Path = path.join(__dirname, 'fixtures', extra1Base);
      const extra2Path = path.join(__dirname, 'fixtures', extra2Base);

      const opts = {
        ...baseOpts,
        extraResource: [extra1Path, extra2Path],
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.readFileSync(extra1Path, 'utf8')).toEqual(
        fs.readFileSync(path.join(resourcesPath, extra1Base), 'utf8'),
      );

      expect(fs.readFileSync(extra2Path, 'utf8')).toEqual(
        fs.readFileSync(path.join(resourcesPath, extra2Base), 'utf8'),
      );
    });
  });

  describe.runIf(process.platform === 'linux')('Linux', async () => {
    it('sanitizes binary name', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: '@username/package-name',
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const binary = path.join(paths[0], '@username-package-name');
      expect(binary).toBeFile();
    });

    it('honours the executableName option', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: 'PackageName',
        executableName: 'my-package',
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const binary = path.join(paths[0], 'my-package');
      expect(binary).toBeFile();
    });
  });

  it('can package with dir: relative path', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      name: 'relativePathTest',
      dir: path.join('.', 'test', 'fixtures', 'basic'), // dir is relative to process.cwd()
    };

    const paths = await packager(opts);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toEqual(
      path.join(
        opts.out,
        generateFinalBasename({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
          arch: getHostArch() as OfficialArch,
        }),
      ),
    );
  });

  describe('electronZipDir', () => {
    it('can package with electronZipDir', async ({ baseOpts }) => {
      const customDir = path.join(baseOpts.tmpdir as string, 'download');
      const opts = {
        ...baseOpts,
        name: 'electronZipDirTest',
        electronZipDir: customDir,
        platform: 'linux',
        arch: 'x64',
      } as const;
      await fs.promises.mkdir(customDir, { recursive: true });

      const zipPath = await downloadElectronZip(createDownloadOpts(opts, 'linux', 'x64'));
      await fs.promises.copyFile(zipPath, path.join(customDir, path.basename(zipPath)));

      const paths = await packager(opts);

      expect(paths).toHaveLength(1);
      expect(paths[0]).toBeDirectory();
    });

    it('throws if electronZipDir does not exist', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        electronZipDir: path.join(baseOpts.tmpdir as string, 'does-not-exist'),
      };

      await expect(packager(opts)).rejects.toThrowError('Electron ZIP directory does not exist');
    });
  });

  describe('asar', () => {
    it('can package with asar', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        asar: { unpack: '*.pac', unpackDir: 'dir_to_unpack' },
      };

      const paths = await packager(opts);

      expect(paths).toHaveLength(1);
      expect(paths[0]).toBeDirectory();

      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.existsSync(path.join(resourcesPath, 'app'))).toBe(false);
      expect(fs.existsSync(path.join(resourcesPath, 'app.asar'))).toBe(true);
      expect(fs.existsSync(path.join(resourcesPath, 'app.asar.unpacked'))).toBe(true);
      expect(fs.existsSync(path.join(resourcesPath, 'app.asar.unpacked', 'dir_to_unpack'))).toBe(
        true,
      );
    });

    it('ignores asar options if prebuiltAsar is set', async ({ baseOpts }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const opts = {
        ...baseOpts,
        dir: path.join(__dirname, 'fixtures', 'asar-prebuilt'),
        prebuiltAsar: path.join(__dirname, 'fixtures', 'asar-prebuilt', 'app.asar'),
        asar: { unpack: '*.pac', unpackDir: 'dir_to_unpack' },
        ignore: ['foo'],
        prune: false,
        derefSymlinks: false,
      };

      const paths = await packager(opts);

      expect(paths).toHaveLength(1);
      expect(paths[0]).toBeDirectory();
      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.existsSync(path.join(resourcesPath, 'app'))).toBe(false);
      expect(fs.existsSync(path.join(resourcesPath, 'app.asar.unpacked'))).toBe(false);
      expect(fs.existsSync(path.join(resourcesPath, 'app.asar'))).toBe(true);
      expect(fs.readFileSync(path.join(resourcesPath, 'app.asar'), 'utf8')).toEqual(
        fs.readFileSync(path.join(__dirname, 'fixtures', 'asar-prebuilt', 'app.asar'), 'utf8'),
      );

      expect(console.warn).toHaveBeenCalledWith(
        'WARNING: prebuiltAsar has been specified, all asar options will be ignored',
      );
      expect(console.warn).toHaveBeenCalledWith(
        'WARNING: prebuiltAsar and ignore are incompatible, ignoring the ignore option',
      );
      expect(console.warn).toHaveBeenCalledWith(
        'WARNING: prebuiltAsar and prune are incompatible, ignoring the prune option',
      );
      expect(console.warn).toHaveBeenCalledWith(
        'WARNING: prebuiltAsar and derefSymlinks are incompatible, ignoring the derefSymlinks option',
      );
    });

    it('throws if prebuiltAsar is a directory', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        dir: path.join(__dirname, 'fixtures', 'asar-prebuilt'),
        prebuiltAsar: path.join(__dirname, 'fixtures', 'asar-prebuilt'),
      };

      await expect(packager(opts)).rejects.toThrowError('prebuiltAsar must be an asar file');
    });
  });

  describe('appVersion', () => {
    it('writes appVersion into the packaged package.json', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        appVersion: '1.2.3',
        platform: 'linux',
        arch: 'x64',
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const asarPath = path.join(
        paths[0],
        generateResourcesPath({ name: opts.name, platform: opts.platform }),
        'app.asar',
      );
      const packageJSON = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8'));
      expect(packageJSON.version).toEqual('1.2.3');

      // The user's source package.json must never be modified
      const sourcePackageJSON = JSON.parse(
        fs.readFileSync(path.join(opts.dir, 'package.json'), 'utf8'),
      );
      expect(sourcePackageJSON.version).toEqual('4.99.101');
    });

    it('writes appVersion into the packaged package.json when asar is disabled', async ({
      baseOpts,
    }) => {
      const opts = {
        ...baseOpts,
        appVersion: '5.6.7',
        asar: false,
        platform: 'linux',
        arch: 'x64',
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const packageJSONPath = path.join(
        paths[0],
        generateResourcesPath({ name: opts.name, platform: opts.platform }),
        'app',
        'package.json',
      );
      const packageJSON = JSON.parse(fs.readFileSync(packageJSONPath, 'utf8'));
      expect(packageJSON.version).toEqual('5.6.7');
    });
  });

  it('should ignore previously-packaged out dir', async ({ baseOpts }) => {
    const fixture = path.join(__dirname, 'fixtures', 'basic');
    const opts = {
      ...baseOpts,
      name: 'ignoreOutDirTest',
      out: path.join(baseOpts.out, 'out'),
    };

    await fs.promises.cp(fixture, opts.out, {
      dereference: true,
      filter: (file) => path.basename(file) !== 'node_modules',
      recursive: true,
    });

    await fs.promises.mkdir(opts.out, { recursive: true });
    await fs.promises.writeFile(path.join(opts.out, 'ignoreMe'), 'test');

    const [p] = await packager(opts);
    const resourcesPath = path.join(
      p,
      generateResourcesPath({
        name: opts.name,
        platform: process.platform as OfficialPlatform,
      }),
    );
    expect(fs.existsSync(path.join(resourcesPath, 'app', path.basename(opts.out)))).toBe(false);
  });

  it('should fail with a descriptive error if the out dir is the app dir', async ({ baseOpts }) => {
    const opts = {
      ...baseOpts,
      out: baseOpts.dir,
    };

    await expect(packager(opts)).rejects.toThrowError(
      `The out directory (${path.resolve(opts.dir)}) is the same as your app directory. The out directory is automatically excluded from packaging, so nothing would be packaged; choose an out directory outside of your app directory`,
    );
  });

  it('should fail with a descriptive error if the out dir contains the main entry point', async ({
    baseOpts,
  }) => {
    const fixture = path.join(__dirname, 'fixtures', 'basic');
    const appDir = path.join(baseOpts.out, 'app');
    await fs.promises.cp(fixture, appDir, {
      dereference: true,
      filter: (file) => path.basename(file) !== 'node_modules',
      recursive: true,
    });
    const packageJSON = JSON.parse(
      await fs.promises.readFile(path.join(appDir, 'package.json'), 'utf8'),
    );
    packageJSON.main = 'dist/main.js';
    await fs.promises.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify(packageJSON, null, 2),
    );
    await fs.promises.mkdir(path.join(appDir, 'dist'), { recursive: true });
    await fs.promises.rename(path.join(appDir, 'main.js'), path.join(appDir, 'dist', 'main.js'));

    const opts = {
      ...baseOpts,
      dir: appDir,
      out: path.join(appDir, 'dist'),
    };

    await expect(packager(opts)).rejects.toThrowError(
      `The out directory (${path.join(appDir, 'dist')}) is inside your app directory and contains your app's main entry point (${path.join(appDir, 'dist', 'main.js')}). The out directory is automatically excluded from packaging; choose an out directory outside of your app directory`,
    );
  });

  describe('hooks', () => {
    it.for([
      {
        testOpts: {},
        expectedOutput: [
          'afterFinalizePackageTargets',
          'afterExtract',
          'beforeCopy',
          'afterCopy',
          'afterPrune',
          'afterAsar',
          'afterInitialize',
          'afterComplete',
        ],
      },
      {
        testOpts: { asar: false },
        expectedOutput: [
          'afterFinalizePackageTargets',
          'afterExtract',
          'beforeCopy',
          'afterCopy',
          'afterPrune',
          'afterInitialize',
          'afterComplete',
        ],
      },
      {
        testOpts: { prune: false },
        expectedOutput: [
          'afterFinalizePackageTargets',
          'afterExtract',
          'beforeCopy',
          'afterCopy',
          'afterAsar',
          'afterInitialize',
          'afterComplete',
        ],
      },
    ])(
      'runs expected hooks in order with options $testOpts',
      async ({ testOpts, expectedOutput }, { baseOpts }) => {
        const output: string[] = [];
        const opts: Options = {
          ...baseOpts,
          platform: 'darwin',
          arch: 'x64',
          afterAsar: [
            () => {
              output.push('afterAsar');
            },
          ],
          afterCopy: [
            () => {
              output.push('afterCopy');
            },
          ],
          afterComplete: [
            () => {
              output.push('afterComplete');
            },
          ],
          afterCopyExtraResources: [
            () => {
              output.push('afterCopyExtraResources');
            },
          ],
          afterExtract: [
            () => {
              output.push('afterExtract');
            },
          ],
          afterFinalizePackageTargets: [
            (targets) => {
              output.push('afterFinalizePackageTargets');
              expect(targets).toEqual([
                {
                  arch: 'x64',
                  platform: 'darwin',
                },
              ]);
            },
          ],
          afterInitialize: [
            () => {
              output.push('afterInitialize');
            },
          ],
          afterPrune: [
            () => {
              output.push('afterPrune');
            },
          ],
          beforeCopy: [
            () => {
              output.push('beforeCopy');
            },
          ],
          beforeCopyExtraResources: [
            () => {
              output.push('beforeCopyExtraResources');
            },
          ],
          ...testOpts,
        };

        await packager(opts);
        expect(output).toEqual(expectedOutput);
      },
    );

    it.for([
      {
        hook: 'beforeCopy',
      },
      {
        hook: 'afterCopy',
      },
      {
        hook: 'afterPrune',
      },
    ])('throws an error if prebuiltAsar and $hook is specified', async ({ hook }, { baseOpts }) => {
      const opts = {
        ...baseOpts,
        dir: path.join(__dirname, 'fixtures', 'asar-prebuilt'),
        prebuiltAsar: path.join(__dirname, 'fixtures', 'asar-prebuilt', 'app.asar'),
        [hook]: [
          (_: string, __: string, ___: string, ____: string, callback: () => void) => {
            callback();
          },
        ],
      };

      await expect(packager(opts)).rejects.toThrowError(
        `${hook} is incompatible with prebuiltAsar`,
      );
    });
  });

  describe('prune', () => {
    it('should prune devDependencies and keep dependencies', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        asar: false,
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.existsSync(path.join(resourcesPath, 'app', 'node_modules', 'run-series'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(resourcesPath, 'app', 'node_modules', '@types', 'node'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(resourcesPath, 'app', 'node_modules', 'run-waterfall'))).toBe(
        false,
      );
    });

    it('should prune electron in dependencies', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        dir: path.join(__dirname, 'fixtures', 'electron-in-dependencies'),
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const resourcesPath = path.join(
        paths[0],
        generateResourcesPath({
          name: opts.name,
          platform: process.platform as OfficialPlatform,
        }),
      );

      expect(fs.existsSync(path.join(resourcesPath, 'app', 'node_modules', 'electron'))).toBe(
        false,
      );
    });
  });

  describe.runIf(process.platform === 'darwin')('macOS', () => {
    describe('icon', () => {
      const iconBase = path.join(__dirname, 'fixtures', 'monochrome');
      it.for(['.icns', '.ico', ''])(
        'can package an icon with "%s" extension',
        async (type, { baseOpts }) => {
          const opts = {
            ...baseOpts,
            icon: `${iconBase}${type}`,
          };

          const paths = await packager(opts);
          expect(paths).toHaveLength(1);
          const infoPlist = parseInfoPlist(paths[0]);
          const bundleIconPath = path.join(
            paths[0],
            `${opts.name}.app`,
            'Contents',
            'Resources',
            infoPlist.CFBundleIconFile as string,
          );
          expect(fs.existsSync(bundleIconPath)).toBe(true);

          // We replace all icon formats with .icns
          expect(fs.readFileSync(bundleIconPath, 'utf8')).toEqual(
            fs.readFileSync(path.join(`${iconBase}.icns`), 'utf8'),
          );
        },
      );

      it('skips icon packaging if icon path is invalid', async ({ baseOpts }) => {
        let expectedChecksum;
        const opts: Options = {
          ...baseOpts,
          icon: 'foo/bar/baz',
          afterExtract: [
            async ({ buildPath }) => {
              const hash = crypto.createHash('sha256');
              hash.update(
                await fs.promises.readFile(
                  path.join(buildPath, 'Electron.app', 'Contents', 'Resources', 'electron.icns'),
                ),
              );
              expectedChecksum = hash.digest('hex');
            },
          ],
        };

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);
        const hash = crypto.createHash('sha256');
        hash.update(
          await fs.promises.readFile(
            path.join(paths[0], `${opts.name}.app`, 'Contents', 'Resources', 'electron.icns'),
          ),
        );

        expect(hash.digest('hex')).toEqual(expectedChecksum);
      });
    });

    describe('extendInfo', () => {
      const extraInfoPath = path.join(__dirname, 'fixtures', 'extrainfo.plist');
      const extraInfoParams = plist.parse(fs.readFileSync(extraInfoPath).toString()) as PlistObject;
      it.for([
        { type: 'path', extraInfo: extraInfoPath },
        { type: 'object', extraInfo: extraInfoParams },
      ])('can package with extendInfo', async ({ extraInfo }, { baseOpts }) => {
        const opts = {
          ...baseOpts,
          appBundleId: 'com.electron.extratest',
          appCategoryType: 'public.app-category.music',
          buildVersion: '3.2.1',
          extendInfo: extraInfo,
        };

        const paths = await packager(opts);
        const infoPlist = parseInfoPlist(paths[0]);
        expect(infoPlist.TestKeyString).toBe('String data');
        expect(infoPlist.TestKeyInt).toBe(12345);
        expect(infoPlist.TestKeyBool).toBe(true);
        expect(infoPlist.TestKeyArray).toEqual(['public.content', 'public.data']);
        expect(infoPlist.TestKeyDict).toEqual({
          Number: 98765,
          CFBundleVersion: '0.0.0',
        });
        expect(infoPlist.CFBundleVersion).toBe(opts.buildVersion);
        expect(infoPlist.CFBundleIdentifier).toBe(opts.appBundleId);
        expect(infoPlist.LSApplicationCategoryType).toBe(opts.appCategoryType);
        expect(infoPlist.CFBundlePackageType).toBe('APPL');
      });
    });

    describe('extendHelperInfo', () => {
      const extraHelperInfoPath = path.join(__dirname, 'fixtures', 'extrainfo.plist');
      const extraHelperInfoParams = plist.parse(
        fs.readFileSync(extraHelperInfoPath).toString(),
      ) as PlistObject;
      it.for([
        { type: 'path', extraHelperInfo: extraHelperInfoPath },
        { type: 'object', extraHelperInfo: extraHelperInfoParams },
      ])('can package with extendHelperInfo', async ({ extraHelperInfo }, { baseOpts }) => {
        const opts = {
          ...baseOpts,
          appBundleId: 'com.electron.extratest',
          buildVersion: '3.2.1',
          extendHelperInfo: extraHelperInfo,
        };

        const paths = await packager(opts);
        const helperInfoPlist = parseHelperInfoPlist(paths[0]);
        expect(helperInfoPlist.TestKeyString).toBe('String data');
        expect(helperInfoPlist.TestKeyInt).toBe(12345);
        expect(helperInfoPlist.TestKeyBool).toBe(true);
        expect(helperInfoPlist.TestKeyArray).toEqual(['public.content', 'public.data']);
        expect(helperInfoPlist.TestKeyDict).toEqual({
          Number: 98765,
          CFBundleVersion: '0.0.0',
        });
        expect(helperInfoPlist.CFBundleVersion).toBe(opts.buildVersion);
        expect(helperInfoPlist.CFBundleIdentifier).toBe(`${opts.appBundleId}.helper`);
        expect(helperInfoPlist.CFBundlePackageType).toBe('APPL');
      });
    });

    it('can enable dark mode support in macOS Mojave', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        darwinDarkModeSupport: true,
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.NSRequiresAquaSystemAppearance).toBe(false);
    });

    it('can pass protocol schemes to the Info.plist', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        protocols: [
          {
            name: 'Foo',
            schemes: ['foo'],
          },
          {
            name: 'Bar',
            schemes: ['bar', 'baz'],
          },
        ],
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.CFBundleURLTypes).toEqual([
        {
          CFBundleURLName: 'Foo',
          CFBundleURLSchemes: ['foo'],
        },
        {
          CFBundleURLName: 'Bar',
          CFBundleURLSchemes: ['bar', 'baz'],
        },
      ]);
    });

    describe('executable name', () => {
      it.for([
        {
          type: 'name',
          testOpts: {
            name: 'myName',
          },
          expectedAppName: 'myName',
          expectedExecutableName: 'myName',
        },
        {
          type: 'name with slashes',
          testOpts: {
            name: '@username/package-name',
          },
          expectedAppName: '@username-package-name',
          expectedExecutableName: '@username-package-name',
        },
        {
          type: 'name and executableName',
          testOpts: {
            name: 'myName',
            executableName: 'myExecutableName',
          },
          expectedAppName: 'myName',
          expectedExecutableName: 'myExecutableName',
        },
      ])(
        'names the executable correctly with $type',
        async ({ testOpts, expectedAppName, expectedExecutableName }, { baseOpts }) => {
          const opts = {
            ...baseOpts,
            ...testOpts,
          };

          const paths = await packager(opts);
          expect(paths).toHaveLength(1);
          const binaryPath = path.join(
            paths[0],
            `${expectedAppName}.app`,
            'Contents',
            'MacOS',
            expectedExecutableName,
          );
          expect(binaryPath).toBeFile();
        },
      );

      it('sets the correct Info.plist values', async ({ baseOpts }) => {
        const appBundleIdentifier = 'com.electron.username-package-name';
        const expectedSanitizedName = '@username-package-name';

        const opts = {
          ...baseOpts,
          name: '@username/package-name',
        };

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);
        const infoPlist = parseInfoPlist(paths[0]);

        // CFBundleName is the sanitized app name and CFBundleDisplayName is the non-sanitized app name
        expect(infoPlist.CFBundleDisplayName).toBe(opts.name);
        expect(infoPlist.CFBundleName).toBe(expectedSanitizedName);
        expect(infoPlist.CFBundleIdentifier).toBe(appBundleIdentifier);
      });
    });

    it.for([
      {
        appVersion: '1.0.0',
        buildVersion: '1.0.0.1234',
      },
      {
        appVersion: '1.0.0',
      },
      {},
    ])('sets the correct Info.plist values for the app version', async (testOpts, { baseOpts }) => {
      const opts = {
        ...baseOpts,
        ...testOpts,
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.CFBundleVersion).toBe(
        String(opts.buildVersion ?? opts.appVersion ?? '4.99.101'),
      );
      expect(infoPlist.CFBundleShortVersionString).toBe(String(opts.appVersion ?? '4.99.101'));
    });

    it('sets the correct Info.plist values for the appCategoryType', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        appCategoryType: 'public.app-category.developer-tools',
      };
      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.LSApplicationCategoryType).toBe(opts.appCategoryType);
    });

    describe('appBundleId', () => {
      it.for(['com.electron.app-test', 'com.electron."bãśè tëßt!@#$%^&*()?\'', undefined])(
        'sets the correct app Info.plist values for appBundleId value %s',
        async (appBundleId, { baseOpts }) => {
          const opts = {
            ...baseOpts,
            appBundleId,
          };

          const defaultBundleName = `com.electron.${opts.name.toLowerCase()}`;
          const appBundleIdentifier = filterCFBundleIdentifier(
            opts.appBundleId ?? defaultBundleName,
          );

          const paths = await packager(opts);
          expect(paths).toHaveLength(1);
          const infoPlist = parseInfoPlist(paths[0]);
          expect(infoPlist.CFBundleIdentifier).toBe(appBundleIdentifier);
        },
      );

      it.for([
        {
          testOpts: {
            helperBundleId: 'com.electron.app-test.helper',
          },
          expectedHelperBundleId: 'com.electron.app-test.helper',
        },
        {
          testOpts: {
            appBundleId: 'com.electron.app-test',
          },
          expectedHelperBundleId: 'com.electron.app-test.helper',
        },
      ])(
        'sets the correct legacy helper Info.plist values for $testOpts',
        async ({ testOpts, expectedHelperBundleId }, { baseOpts }) => {
          const opts = {
            ...baseOpts,
            electronVersion: '1.4.13',
            arch: 'x64',
            platform: 'darwin',
            ...testOpts,
          } as const;

          const paths = await packager(opts);
          expect(paths).toHaveLength(1);

          const plistPath = path.join(
            paths[0],
            `${opts.name}.app`,
            'Contents',
            'Frameworks',
            `${opts.name} Helper NP.app`,
            'Contents',
            'Info.plist',
          );
          const infoPlist = plist.parse(fs.readFileSync(plistPath, 'utf8')) as PlistObject;
          expect(infoPlist.CFBundleIdentifier).toBe(`${expectedHelperBundleId}.NP`);
          expect(infoPlist.CFBundleName).toBe(`${opts.name} Helper NP`);
          expect(infoPlist.CFBundleDisplayName).toBe(`${opts.name} Helper NP`);
          expect(infoPlist.CFBundleExecutable).toBe(`${opts.name} Helper NP`);
        },
      );

      it.for([
        {
          testOpts: {
            helperBundleId: 'com.electron.app-test.helper',
          },
          expectedHelperBundleId: 'com.electron.app-test.helper',
        },
        {
          testOpts: {
            appBundleId: 'com.electron.app-test',
          },
          expectedHelperBundleId: 'com.electron.app-test.helper',
        },
      ])(
        'sets the correct helper Info.plist values for $testOpts',
        async ({ testOpts, expectedHelperBundleId }, { baseOpts }) => {
          const opts = {
            ...baseOpts,
            ...testOpts,
          };

          const paths = await packager(opts);
          expect(paths).toHaveLength(1);

          const helperPlist = parseHelperInfoPlist(paths[0]);
          expect(helperPlist.CFBundleIdentifier).toBe(expectedHelperBundleId);
          expect(helperPlist.CFBundleName).toBe(`${opts.name}`);

          for (const helperType of ['GPU', 'Renderer', 'Plugin'] as const) {
            const helperPlist = parseHelperInfoPlist(paths[0], helperType);
            expect(helperPlist.CFBundleName).toBe(`${opts.name} Helper (${helperType})`);
            expect(helperPlist.CFBundleExecutable).toBe(`${opts.name} Helper (${helperType})`);
            expect(helperPlist.CFBundleIdentifier).toBe(`${expectedHelperBundleId}`);
          }
        },
      );
    });

    it('symlinks frameworks', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const frameworkPath = path.join(
        paths[0],
        `${opts.name}.app`,
        'Contents',
        'Frameworks',
        'Electron Framework.framework',
      );

      expect(frameworkPath).toBeDirectory();
      expect(path.join(frameworkPath, 'Electron Framework')).toBeSymlink();
      expect(path.join(frameworkPath, 'Versions', 'Current')).toBeSymlink();
    });

    it('does not handle EH and NP helpers for modern Electron versions', async ({ baseOpts }) => {
      const helpers = ['Helper EH', 'Helper NP'];
      const helperPaths: string[] = [];
      const opts: Options = {
        ...baseOpts,
        afterExtract: [
          async ({ buildPath }) => {
            await Promise.all(
              helpers.map(async (helper) => {
                const helperPath = path.join(
                  buildPath,
                  `${opts.name}.app`,
                  'Contents',
                  'Frameworks',
                  `${opts.name} ${helper}.app`,
                );
                helperPaths.push(helperPath);
                await fs.promises.rm(helperPath, {
                  recursive: true,
                  force: true,
                });
              }),
            );
          },
        ],
      };

      await packager(opts);
      for (const helperPath of helperPaths) {
        expect(fs.existsSync(helperPath)).toBe(false);
      }
    });

    it('maps appCopyright to NSHumanReadableCopyright', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        appCopyright: 'Copyright © 2013–2025 Organization. All rights reserved.',
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.NSHumanReadableCopyright).toBe(opts.appCopyright);
    });

    it('maps usageDescription to the correct keys', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        usageDescription: {
          Microphone: 'I am a Karaoke app',
        },
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const infoPlist = parseInfoPlist(paths[0]);
      expect(infoPlist.NSMicrophoneUsageDescription).toBe(opts.usageDescription.Microphone);
    });

    it('can package an app named Electron', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: 'Electron',
      };

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const appPath = path.join(paths[0], 'Electron.app');
      expect(appPath).toBeDirectory();
      expect(path.join(appPath, 'Contents', 'MacOS', 'Electron')).toBeFile();
    });

    describe('asar integrity hashes', () => {
      it('does not insert hashes when asar is disabled', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          asar: false,
        };

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);
        const infoPlist = parseInfoPlist(paths[0]);
        expect(infoPlist.ElectronAsarIntegrity).toBeUndefined();
      });

      it('inserts hashes when asar is enabled', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          asar: true,
        };

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);
        const infoPlist = parseInfoPlist(paths[0]);
        expect(infoPlist.ElectronAsarIntegrity).toEqual({
          'Resources/app.asar': {
            algorithm: 'SHA256',
            // Changes whenever the default package.json sanitizer changes the
            // bundled app's contents.
            hash: '1ef463648455a3760882316029e8516d8b6f9ea9e9d3eb7af0cc66c603ac86c3',
          },
        });
      });

      it('inserts hashes when prebuilt asar is used', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          dir: path.join(__dirname, 'fixtures', 'asar-prebuilt'),
          prebuiltAsar: path.join(__dirname, 'fixtures', 'asar-prebuilt', 'app.asar'),
        };

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);
        const infoPlist = parseInfoPlist(paths[0]);
        expect(infoPlist.ElectronAsarIntegrity).toEqual({
          'Resources/app.asar': {
            algorithm: 'SHA256',
            hash: '5efe069acf1f8d2622f2da149fcedcd5e17f9e7f4bc6f7ffe89255ee96647d4f',
          },
        });
      });
    });

    describe('asar integrity digest', () => {
      it('writes digest into Electron Framework binary when asar is enabled', async ({
        baseOpts,
      }) => {
        const opts = {
          ...baseOpts,
          asar: true,
        };

        const [finalPath] = await packager(opts);
        const appPath = path.join(finalPath, `${opts.name}.app`);
        const frameworkPath = path.join(
          appPath,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Electron Framework',
        );
        const binary = fs.readFileSync(frameworkPath);
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);

        const sentinelIndex = binary.indexOf(sentinel);
        expect(sentinelIndex).not.toBe(-1);

        const base = sentinelIndex + sentinel.length;
        expect(binary.readUInt8(base)).toBe(1); // used = true
        expect(binary.readUInt8(base + 1)).toBe(1); // version = 1

        // Verify the stored digest matches a fresh calculation from the plist
        const infoPlist = parseInfoPlist(finalPath);
        const integrity = infoPlist.ElectronAsarIntegrity as Record<
          string,
          { algorithm: string; hash: string }
        >;
        const expectedDigest = computeExpectedDigest(integrity);
        const storedDigest = binary.subarray(base + 2, base + 2 + 32);
        expect(storedDigest).toEqual(expectedDigest);
      });

      it('does not write digest when asar is disabled', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          asar: false,
        };

        const [finalPath] = await packager(opts);
        const appPath = path.join(finalPath, `${opts.name}.app`);
        const frameworkPath = path.join(
          appPath,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Electron Framework',
        );
        const binary = fs.readFileSync(frameworkPath);
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);

        const sentinelIndex = binary.indexOf(sentinel);
        expect(sentinelIndex).not.toBe(-1);
        const base = sentinelIndex + sentinel.length;
        expect(binary.readUInt8(base)).toBe(0); // used = false
      });

      it('does not patch or re-sign the framework when asarIntegrityDigest is false', async ({
        baseOpts,
      }) => {
        const opts = {
          ...baseOpts,
          asar: true,
          asarIntegrityDigest: false,
        };

        const [finalPath] = await packager(opts);
        const frameworkDir = path.join(
          finalPath,
          `${opts.name}.app`,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
        );
        const binary = fs.readFileSync(path.join(frameworkDir, 'Electron Framework'));
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);

        const sentinelIndex = binary.indexOf(sentinel);
        expect(sentinelIndex).not.toBe(-1);
        // The slot stays unwritten, so Electron fails open at runtime.
        expect(binary.readUInt8(sentinelIndex + sentinel.length)).toBe(0); // used = false
        // The framework is not re-signed, so no per-arch resource seal is
        // added that would make separately-packaged arch outputs differ in
        // ways a manual @electron/universal merge rejects.
        expect(fs.existsSync(path.join(frameworkDir, 'Versions', 'A', '_CodeSignature'))).toBe(
          false,
        );
      });

      it('writes digest from Info.plist fallback when asarIntegrity is not set on the instance', async ({
        baseOpts,
      }) => {
        // This simulates the universal build path where the shell MacApp instance
        // doesn't have asarIntegrity set, but the merged app's Info.plist does.
        const opts = {
          ...baseOpts,
          asar: true,
        };

        const [finalPath] = await packager(opts);
        const appPath = path.join(finalPath, `${opts.name}.app`);
        const frameworkPath = path.join(
          appPath,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Electron Framework',
        );

        // Read the expected digest from the plist (written during normal packaging)
        const infoPlist = parseInfoPlist(finalPath);
        const integrity = infoPlist.ElectronAsarIntegrity as Record<
          string,
          { algorithm: string; hash: string }
        >;
        const expectedDigest = computeExpectedDigest(integrity);

        // Zero out the digest area in the binary to simulate a fresh universal merge
        const binary = fs.readFileSync(frameworkPath);
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);
        const sentinelIndex = binary.indexOf(sentinel);
        expect(sentinelIndex).not.toBe(-1);
        const base = sentinelIndex + sentinel.length;
        binary.fill(0, base, base + 34);
        fs.writeFileSync(frameworkPath, binary);

        // Create a MacApp instance without asarIntegrity set, pointing at the packaged app
        const macApp = new MacApp(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { ...opts, platform: 'darwin', arch: 'x64' } as any,
          '',
        );
        // Point stagingPath at the output directory so renamedAppPath resolves correctly
        macApp.cachedStagingPath = finalPath;
        expect(macApp.asarIntegrity).toBeUndefined();

        await macApp.setIntegrityDigest();

        // Verify the digest was written correctly from the plist fallback
        const updatedBinary = fs.readFileSync(frameworkPath);
        const updatedBase = updatedBinary.indexOf(sentinel) + sentinel.length;
        expect(updatedBinary.readUInt8(updatedBase)).toBe(1); // used = true
        expect(updatedBinary.readUInt8(updatedBase + 1)).toBe(1); // version = 1
        const storedDigest = updatedBinary.subarray(updatedBase + 2, updatedBase + 2 + 32);
        expect(storedDigest).toEqual(expectedDigest);
      });

      it('finds a sentinel that straddles a 4 MB chunk boundary', async ({ baseOpts }) => {
        // The chunked scanner overreads sentinel.length-1 bytes into the next
        // chunk so a sentinel split across a boundary is still detected. This
        // is the one correctness invariant that makes chunking safe, and the
        // real framework binary's sentinel almost never lands on a boundary.
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);
        const SCAN_CHUNK_SIZE = 4 * 1024 * 1024;
        const sentinelOffset = SCAN_CHUNK_SIZE - 10;
        const fileSize = sentinelOffset + sentinel.length + 34 + 64;

        const binary = Buffer.alloc(fileSize);
        sentinel.copy(binary, sentinelOffset);

        const appPath = path.join(baseOpts.out, `${baseOpts.name}.app`);
        const frameworkPath = path.join(
          appPath,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Electron Framework',
        );
        fs.mkdirSync(path.dirname(frameworkPath), { recursive: true });
        fs.writeFileSync(frameworkPath, binary);

        const macApp = new MacApp(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { ...baseOpts, platform: 'darwin', arch: 'x64' } as any,
          '',
        );
        macApp.cachedStagingPath = baseOpts.out;
        const integrity = {
          'Resources/app.asar': {
            algorithm: 'SHA256',
            hash: 'a'.repeat(64),
          },
        };
        macApp.asarIntegrity = integrity;

        await macApp.setIntegrityDigest();

        const result = fs.readFileSync(frameworkPath);
        const base = sentinelOffset + sentinel.length;
        expect(result.readUInt8(base)).toBe(1); // used = true
        expect(result.readUInt8(base + 1)).toBe(1); // version = 1
        expect(result.subarray(base + 2, base + 34)).toEqual(computeExpectedDigest(integrity));
      });

      it('writes digest to every sentinel in a multi-slice binary', async ({ baseOpts }) => {
        // Universal macOS binaries contain one sentinel per arch slice. Place
        // each in a different 4 MB chunk so concurrent workers discover them
        // independently and positions.sort() + the multi-write loop are both
        // exercised.
        const sentinel = Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL);
        const SCAN_CHUNK_SIZE = 4 * 1024 * 1024;
        const offsets = [1024, SCAN_CHUNK_SIZE + 1024];
        const fileSize = offsets[1] + sentinel.length + 34 + 64;

        const binary = Buffer.alloc(fileSize);
        for (const off of offsets) sentinel.copy(binary, off);

        const appPath = path.join(baseOpts.out, `${baseOpts.name}.app`);
        const frameworkPath = path.join(
          appPath,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Electron Framework',
        );
        fs.mkdirSync(path.dirname(frameworkPath), { recursive: true });
        fs.writeFileSync(frameworkPath, binary);

        const macApp = new MacApp(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { ...baseOpts, platform: 'darwin', arch: 'x64' } as any,
          '',
        );
        macApp.cachedStagingPath = baseOpts.out;
        const integrity = {
          'Resources/app.asar': {
            algorithm: 'SHA256',
            hash: 'b'.repeat(64),
          },
        };
        macApp.asarIntegrity = integrity;

        await macApp.setIntegrityDigest();

        const result = fs.readFileSync(frameworkPath);
        const expectedDigest = computeExpectedDigest(integrity);

        for (const off of offsets) {
          const base = off + sentinel.length;
          expect(result.readUInt8(base)).toBe(1); // used = true
          expect(result.readUInt8(base + 1)).toBe(1); // version = 1
          expect(result.subarray(base + 2, base + 34)).toEqual(expectedDigest);
        }
      });

      it('leaves a valid ad-hoc framework signature when osxSign is not specified', async ({
        baseOpts,
      }) => {
        // Patching the digest invalidates the framework's shipped ad-hoc
        // signature; without the re-sign fallback, unsigned packages are
        // killed at launch on Apple Silicon.
        const opts = {
          ...baseOpts,
          asar: true,
        };

        const [finalPath] = await packager(opts);
        const frameworkPath = path.join(
          finalPath,
          `${opts.name}.app`,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
        );

        // Guard against a vacuous pass: the digest must actually have been
        // written before the signature check means anything.
        const binary = fs.readFileSync(path.join(frameworkPath, 'Electron Framework'));
        const sentinelIndex = binary.indexOf(Buffer.from(MacApp.INTEGRITY_DIGEST_SENTINEL));
        expect(sentinelIndex).not.toBe(-1);
        expect(binary.readUInt8(sentinelIndex + MacApp.INTEGRITY_DIGEST_SENTINEL.length)).toBe(1);

        await expect(
          util.promisify(exec)(`codesign --verify --strict "${frameworkPath}"`),
        ).resolves.toEqual(expect.anything());
      });
    });

    describe('codesign', () => {
      it('can sign the app', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          osxSign: { identity: 'codesign.electronjs.org' },
        };

        const [finalPath] = await packager(opts);
        const appPath = path.join(finalPath, `${opts.name}.app`);
        expect(appPath).toBeDirectory();
        await expect(
          util.promisify(exec)(`codesign --verify --verbose ${appPath}`),
        ).resolves.toEqual(expect.anything());
      });
    });

    describe('Mac App Store', () => {
      it('can package for MAS', async ({ baseOpts }) => {
        const opts = {
          ...baseOpts,
          name: 'masTest',
          arch: 'x64',
          platform: 'mas',
        } as const;

        const paths = await packager(opts);
        expect(paths).toHaveLength(1);

        expect(console.warn).toHaveBeenCalledWith(
          'WARNING: signing is required for mas builds. Provide the osx-sign option, or manually sign the app later.',
        );

        const helperName = `${opts.name} Login Helper`;
        const helperPath = path.join(
          paths[0],
          `${opts.name}.app`,
          'Contents',
          'Library',
          'LoginItems',
          `${helperName}.app`,
        );

        expect(helperPath).toBeDirectory();
        const plistPath = path.join(helperPath, 'Contents', 'Info.plist');
        const plistData = plist.parse(fs.readFileSync(plistPath, 'utf8')) as PlistObject;
        expect(plistData.CFBundleExecutable).toBe(helperName);
        expect(plistData.CFBundleName).toBe(helperName);
        expect(plistData.CFBundleIdentifier).toBe('com.electron.mastest.loginhelper');

        const contentsPath = path.join(helperPath, 'Contents');
        expect(path.join(contentsPath, 'MacOS', helperName)).toBeFile();
      });
    });
  });

  describe.runIf(process.platform === 'win32')('Windows', () => {
    it('sanitizes the executable name', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: '@username/package-name',
        platform: 'win32',
        arch: 'x64',
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const exePath = path.join(paths[0], `@username-package-name.exe`);
      expect(exePath).toBeFile();
    });

    it('uses the executableName option', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: '@username/package-name',
        executableName: 'my-app-executable',
        platform: 'win32',
        arch: 'x64',
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const exePath = path.join(paths[0], `my-app-executable.exe`);
      expect(exePath).toBeFile();
    });

    it('sets an icon', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: 'icon-test',
        icon: path.join(__dirname, 'fixtures', 'icon.ico'),
        platform: 'win32',
        arch: 'x64',
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);
      const exePath = path.join(paths[0], `icon-test.exe`);
      expect(exePath).toBeFile();
    });

    it('sets the correct metadata in the exe', async ({ baseOpts }) => {
      const opts = {
        ...baseOpts,
        name: 'versionInfoTest',
        platform: 'win32',
        arch: 'x64',
        appVersion: '1.2.3',
        buildVersion: '4.5.6',
        win32metadata: { 'requested-execution-level': 'requireAdministrator' },
      } as const;

      const paths = await packager(opts);
      expect(paths).toHaveLength(1);

      const exe = NtExecutable.from(
        await fs.promises.readFile(path.join(paths[0], 'versionInfoTest.exe')),
      );
      const res = NtExecutableResource.from(exe);

      const manifest = res.entries.find((e) => e.type === 24)!;
      const manifestString = Buffer.from(manifest.bin).toString('utf-8');
      expect(manifestString).toContain('requireAdministrator');

      const versionInfo = Resource.VersionInfo.fromEntries(res.entries);
      expect(versionInfo.length).toBe(1);
      const version = versionInfo[0];
      const langs = version.getAllLanguagesForStringValues();
      expect(langs.length).toBe(1);
      expect(version.getStringValues(langs[0]).FileVersion).toBe('4.5.6');
      expect(version.getStringValues(langs[0]).ProductVersion).toBe('1.2.3');
    });
  });
});
