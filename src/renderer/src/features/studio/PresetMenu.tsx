// What to start a player from: the ArchipelaGOAT profiles of the game, grouped by family (Durée,
// Difficulté, Style), then its own presets (Archipelago's option presets, from the local templates or
// the site) and the way back to the defaults, as rows of chips. Each one starts over from the defaults.
import { IconRestore, IconSparkles, IconWand } from '@tabler/icons-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { PROFILE_FAMILIES } from '@shared/profiles'
import type { GameProfile } from '@shared/types'
import { Tooltip } from '../../design/components'
import { optionValueText, profileChecksText } from '../../lib/option-text'
import './PresetMenu.css'

export interface PresetMenuProps {
  presets: readonly string[]
  /**
   * The game's profiles, those left out for another one's twin excepted; none while they are not
   * known (or the game has no schema).
   */
  profiles: readonly GameProfile[]
  /** `null`: the defaults. */
  onApply: (preset: string | null) => void
  onApplyProfile: (profile: GameProfile) => void
  className?: string
}

function ProfileChip({
  profile,
  onApply,
}: {
  profile: GameProfile
  onApply: (profile: GameProfile) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Tooltip
      side="bottom"
      content={
        profile.changes.length === 0 ? (
          t('profiles.noChanges')
        ) : (
          <ul className="preset-changes">
            {profile.changes.map(({ key, from, to }) => (
              <li key={key}>
                {t('profiles.change', { key, from: optionValueText(from), to: optionValueText(to) })}
              </li>
            ))}
          </ul>
        )
      }
    >
      <button
        type="button"
        className="preset-chip"
        data-profile={profile.id}
        onClick={() => onApply(profile)}
      >
        {t(`profiles.names.${profile.id}`)}{' '}
        <span className="preset-chip__checks" data-measured={profile.checks !== null || undefined}>
          {profileChecksText(profile, t)}
        </span>
      </button>
    </Tooltip>
  )
}

export function PresetMenu({
  presets,
  profiles,
  onApply,
  onApplyProfile,
  className,
}: PresetMenuProps): React.JSX.Element {
  const { t } = useTranslation()
  const profilesLabelId = useId()
  const presetsLabelId = useId()
  const familyId = useId()
  const families = PROFILE_FAMILIES.map(({ family, ids }) => ({
    family,
    // A profile that does not generate with the game is not offered.
    items: ids.flatMap((id) => profiles.find((profile) => profile.id === id && !profile.error) ?? []),
  })).filter(({ items }) => items.length > 0)
  return (
    <div className={className ? `preset-menu ${className}` : 'preset-menu'}>
      {profiles.length > 0 && (
        <div role="group" aria-labelledby={profilesLabelId} className="preset-menu__row" data-kind="profiles">
          <span id={profilesLabelId} className="preset-menu__label">
            <IconSparkles aria-hidden="true" />
            {t('screens.studio.presets.profiles')}
          </span>
          <div className="preset-menu__families">
            {families.map(({ family, items }) => (
              <div
                key={family}
                role="group"
                aria-labelledby={`${familyId}-${family}`}
                className="preset-menu__family"
                data-family={family}
              >
                <span id={`${familyId}-${family}`} className="preset-menu__family-label">
                  {t(`profiles.families.${family}`)}
                </span>
                <div className="preset-menu__chips">
                  {items.map((profile) => (
                    <ProfileChip key={profile.id} profile={profile} onApply={onApplyProfile} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      <div role="group" aria-labelledby={presetsLabelId} className="preset-menu__row">
        <span id={presetsLabelId} className="preset-menu__label">
          <IconWand aria-hidden="true" />
          {t('screens.studio.presets.label')}
        </span>
        <div className="preset-menu__chips">
          {presets.map((name) => (
            <button key={name} type="button" className="preset-chip" onClick={() => onApply(name)}>
              {name}
            </button>
          ))}
          <button
            type="button"
            className="preset-chip"
            data-defaults=""
            title={t('screens.studio.presets.hint')}
            onClick={() => onApply(null)}
          >
            <IconRestore aria-hidden="true" />
            {t('screens.studio.presets.defaults')}
          </button>
        </div>
      </div>
    </div>
  )
}
