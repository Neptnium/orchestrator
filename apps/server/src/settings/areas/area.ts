import type {
  InstallationSettingArea,
  InstallationSettingKeyOf,
  InstallationSettings,
} from '@app/protocol';
import type { AppConfig } from '../../config/config.js';

/**
 * One area of the installation settings on the server: whether its readers
 * read the store yet, and what the environment gives its settings.
 *
 * @remarks
 * Each area has its own file so that the change moving an area's readers to
 * the store flips `servedFromStore` there and edits no shared file.
 */
export interface InstallationSettingsArea<Area extends InstallationSettingArea> {
  /** The area. */
  readonly area: Area;
  /**
   * False while the area's readers still read the configuration: the
   * environment decides and the store only keeps a copy. True once they
   * read the store: the environment is imported one last time, then ignored.
   */
  readonly servedFromStore: boolean;
  /**
   * Gives the area's settings the values the server's environment sets.
   * @param config - The validated configuration.
   * @returns One value per setting of the area, defaults included.
   */
  fromConfig(config: AppConfig): Pick<InstallationSettings, InstallationSettingKeyOf<Area>>;
}
