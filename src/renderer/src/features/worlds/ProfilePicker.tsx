// The profile of « Jeu prêt »: one radio group of compact chips, in three labelled sections (Durée,
// Difficulté, Style), each chip with its name and its checks. The arrows move the choice across the
// whole group, Home and End go to its ends; Tab enters it on the profile chosen.
import { useId, useRef, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { PROFILE_FAMILIES } from '@shared/profiles'
import type { GameProfile, ProfileId } from '@shared/types'
import { sfx } from '../../design/sfx'
import { profileChecksText } from '../../lib/option-text'
import './ProfilePicker.css'

/** A profile offered: its figures, or null while the game has no option schema yet. */
export interface OfferedProfile {
  id: ProfileId
  profile: GameProfile | null
}

export interface ProfilePickerProps {
  /** The profiles to pick from; the others (left out for another one's twin) are not shown. */
  offered: readonly OfferedProfile[]
  value: ProfileId
  onChange: (id: ProfileId) => void
  /** The id of the visible heading that names the radio group. */
  labelledBy: string
}

const NEXT_KEYS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }

export function ProfilePicker({
  offered,
  value,
  onChange,
  labelledBy,
}: ProfilePickerProps): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const buttons = useRef(new Map<ProfileId, HTMLButtonElement>())
  const byId = new Map(offered.map((one) => [one.id, one]))
  const families = PROFILE_FAMILIES.map(({ family, ids }) => ({
    family,
    items: ids.flatMap((one) => byId.get(one) ?? []),
  })).filter(({ items }) => items.length > 0)
  // The order the arrows go through: the order the chips show.
  const order = families.flatMap(({ items }) => items.map((item) => item.id))
  const focusable = order.includes(value) ? value : order[0]

  const select = (next: ProfileId): void => {
    if (next !== value) {
      sfx.play('blip')
      onChange(next)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, from: ProfileId): void => {
    const at = order.indexOf(from)
    let to: number | undefined
    const step = NEXT_KEYS[event.key]
    if (step !== undefined) to = (at + step + order.length) % order.length
    else if (event.key === 'Home') to = 0
    else if (event.key === 'End') to = order.length - 1
    const next = to === undefined ? undefined : order[to]
    if (next === undefined) return
    event.preventDefault()
    select(next)
    buttons.current.get(next)?.focus()
  }

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="profile-picker">
      {families.map(({ family, items }) => (
        <div
          key={family}
          role="group"
          aria-labelledby={`${id}-${family}`}
          className="profile-picker__family"
          data-family={family}
        >
          <span id={`${id}-${family}`} className="profile-picker__family-label">
            {t(`profiles.families.${family}`)}
          </span>
          <div className="profile-picker__chips">
            {items.map(({ id: one, profile }) => (
              <button
                key={one}
                ref={(node) => {
                  if (node) buttons.current.set(one, node)
                  else buttons.current.delete(one)
                }}
                type="button"
                role="radio"
                aria-checked={one === value}
                tabIndex={one === focusable ? 0 : -1}
                className="profile-chip"
                data-profile={one}
                onClick={() => select(one)}
                onKeyDown={(event) => onKeyDown(event, one)}
              >
                <span className="profile-chip__name">{t(`profiles.names.${one}`)}</span>{' '}
                {profile && (
                  <span className="profile-chip__checks" data-measured={profile.checks !== null || undefined}>
                    {profileChecksText(profile, t)}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
