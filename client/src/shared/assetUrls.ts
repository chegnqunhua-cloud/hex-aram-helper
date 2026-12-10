export const SPELL_DDRAGON_MAP: Record<string, string> = {
  '1': 'SummonerBoost',
  '3': 'SummonerExhaust',
  '4': 'SummonerFlash',
  '6': 'SummonerHaste',
  '7': 'SummonerHeal',
  '11': 'SummonerSmite',
  '13': 'SummonerMana',
  '14': 'SummonerDot',
  '21': 'SummonerBarrier',
  '32': 'SummonerSnowball'
}

export interface AssetTarget {
  url: string
  cacheFile: string
  mime: string
}

export function resolveAssetTarget(category: string, key: string, ddVersion: string): AssetTarget | null {
  const ver = /^\d+\.\d+\.\d+$/.test(ddVersion) ? ddVersion : '16.23.1'

  if (category === 'champion') {
    if (!/^[A-Za-z0-9_]{1,40}$/.test(key)) return null
    return {
      url: `https://ddragon.leagueoflegends.com/cdn/${ver}/img/champion/${key}.png`,
      cacheFile: `champion/${key}.png`,
      mime: 'image/png'
    }
  }

  if (category === 'splash') {
    if (!/^[A-Za-z0-9_]{1,40}$/.test(key)) return null
    return {
      url: `https://ddragon.leagueoflegends.com/cdn/img/champion/splash/${key}_0.jpg`,
      cacheFile: `splash/${key}_0.jpg`,
      mime: 'image/jpeg'
    }
  }

  if (category === 'item') {
    if (!/^\d{3,6}$/.test(key)) return null
    return {
      url: `https://ddragon.leagueoflegends.com/cdn/${ver}/img/item/${key}.png`,
      cacheFile: `item/${key}.png`,
      mime: 'image/png'
    }
  }

  if (category === 'spell') {
    const file = SPELL_DDRAGON_MAP[key]
    if (!file) return null
    return {
      url: `https://ddragon.leagueoflegends.com/cdn/${ver}/img/spell/${file}.png`,
      cacheFile: `spell/${file}.png`,
      mime: 'image/png'
    }
  }

  return null
}

export function championIconUrl(en?: string): string {
  return en && /^[A-Za-z0-9_]{1,40}$/.test(en) ? `hex-asset://champion/${en}` : ''
}

export function championSplashUrl(en?: string): string {
  return en && /^[A-Za-z0-9_]{1,40}$/.test(en) ? `hex-asset://splash/${en}` : ''
}

export function itemIconUrl(id?: string): string {
  return id && /^\d{3,6}$/.test(id) ? `hex-asset://item/${id}` : ''
}

export function spellIconUrl(id?: string): string {
  return id && SPELL_DDRAGON_MAP[id] ? `hex-asset://spell/${id}` : ''
}
