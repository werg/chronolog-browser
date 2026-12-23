// SPDX-License-Identifier: MIT
// Which button of a cookie box says no to everything that is not necessary. Never one that agrees to more:
// a button that is not known here stays for a person.

const NO = [
  // English
  /(?:(?:use|accept|allow) )?only (?:strictly )?(?:necessary|essential|required)(?: cookies)?/,
  /(?:use|accept|allow) (?:strictly )?(?:necessary|essential|required)(?: cookies)?(?: only)?/,
  /(?:strictly )?(?:necessary|essential|required)(?: cookies)? only/,
  /(?:reject|decline|refuse|deny)(?: all)?(?: (?:optional|additional|unnecessary|non-?essential|non-?necessary))?(?: cookies)?/,
  /continue without (?:accepting|agreeing|consent)/,
  /(?:do not|don't) (?:accept|agree|consent|allow)/,
  // German
  /(?:nur |ausschließlich )(?:technisch )?(?:notwendige|erforderliche|essenzielle|essentielle)(?: cookies)?(?: akzeptieren| zulassen| erlauben| verwenden)?/,
  /(?:technisch )?(?:notwendige|erforderliche|essenzielle|essentielle)(?: cookies)? (?:akzeptieren|zulassen|erlauben|verwenden)/,
  /(?:alle |alles |optionale )?(?:cookies )?ablehnen/,
  /(?:weiter )?ohne (?:einwilligung|zustimmung)(?: fortfahren)?/,
  // French
  /(?:tout )?refuser(?: tout| tous)?(?: les cookies)?/,
  /continuer sans accepter/,
  /(?:accepter )?(?:uniquement|seulement) les (?:cookies )?(?:nécessaires|essentiels)/,
  // Spanish
  /rechazar(?: todo| todas| todos)?(?: las| los)?(?: cookies)?/,
  /(?:usar |aceptar )?(?:solo|sólo|únicamente) (?:las |los )?(?:cookies )?(?:necesarias|esenciales)/,
  /continuar sin aceptar/,
  // Portuguese
  /(?:rejeitar|recusar)(?: tudo| todos| todas)?(?: os| as)?(?: cookies)?/,
  /(?:aceitar )?(?:apenas|somente|só) (?:os )?(?:cookies )?(?:necessários|essenciais)/,
  // Italian
  /(?:rifiuta|rifiutare)(?: tutto| tutti)?(?: i)?(?: cookie)?/,
  /(?:accetta )?solo (?:i )?(?:cookie )?(?:necessari|essenziali|tecnici)/,
  /continua senza accettare/,
  // Dutch
  /(?:alles |alle cookies |cookies )?(?:weigeren|afwijzen)/,
  /(?:alleen|enkel) (?:noodzakelijke|functionele|essentiële)(?: cookies)?(?: accepteren| toestaan)?/,
].map(r => new RegExp(`^(?:${r.source})$`))

/** Whether a button says that only what is necessary may be stored. */
export function refuses(label: string): boolean {
  if (label.length > 80) return false
  const text = label.normalize('NFC').toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '').replace(/\s+/g, ' ')
  return NO.some(r => r.test(text))
}

/** Whether a text asks for leave to store things. */
export const aboutCookies = (text: string): boolean => /\bcookies?\b|\bgdpr\b|dsgvo|\bconsent\b|einwilligung|consentement|consentimiento|consentimento|\bconsenso\b|toestemming/i.test(text)
