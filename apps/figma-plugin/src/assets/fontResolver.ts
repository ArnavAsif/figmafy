import { splitFontName, type TypographyStyle } from '@web2figma/shared-schema';
import type { FontFallbackRecord } from '../messages.js';

function familyKey(name: string) {
  return name.replace(/^__|_[a-f0-9]{6,}$/gi, '').replace(/[\s_-]+/g, '').toLowerCase();
}

function getStyleCandidates(weight: number, italic: boolean): string[] {
  const baseByWeight: Record<number, string[]> = {
    100: ['Thin', 'Hairline', 'ExtraLight', 'Regular'],
    200: ['ExtraLight', 'Extra Light', 'UltraLight', 'Light', 'Regular'],
    300: ['Light', 'Book', 'Regular'],
    400: ['Regular', 'Normal', 'Book'],
    500: ['Medium', 'Regular'],
    600: ['SemiBold', 'Semi Bold', 'DemiBold', 'Bold', 'Medium', 'Regular'],
    700: ['Bold', 'SemiBold', 'Regular'],
    800: ['ExtraBold', 'Extra Bold', 'Heavy', 'Bold', 'Regular'],
    900: ['Black', 'Heavy', 'ExtraBold', 'Bold', 'Regular'],
  };

  const rounded = Math.max(100, Math.min(900, Math.round(weight / 100) * 100));
  const styles = baseByWeight[rounded] ?? ['Regular'];

  if (!italic) return styles;

  const italicCandidates: string[] = [];
  for (const s of styles) {
    if (s === 'Regular') {
      italicCandidates.push('Italic', 'Oblique');
    } else {
      italicCandidates.push(`${s} Italic`, `${s}Italic`);
    }
  }
  return [...italicCandidates, ...styles];
}

/**
 * Resolves and loads Figma fonts before setting characters on TextNodes.
 * Uses `figma.listAvailableFontsAsync()` once per import (when supported) for exact
 * case-insensitive family/style matching, caches all loaded fonts, and records every
 * substitution transparently (never silently swapping fonts).
 */
export class FontResolver {
  private readonly loaded = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly fallbacks = new Map<string, FontFallbackRecord>();
  private availableByLowerFamily: Map<string, FontName[]> | null = null;
  private readonly familyAliases = new Map<string, FontName[]>();
  private catalogReady?: Promise<void>;

  private key(font: FontName): string {
    return `${font.family}::${font.style}`;
  }

  private async ensureCatalog(): Promise<void> {
    try {
      if (typeof figma.listAvailableFontsAsync === 'function') {
        const list = await figma.listAvailableFontsAsync();
        const map = new Map<string, FontName[]>();
        for (const item of list) {
          const lower = item.fontName.family.toLowerCase();
          const bucket = map.get(lower);
          if (bucket) bucket.push(item.fontName);
          else {
            const family = [item.fontName];
            map.set(lower, family);
            this.familyAliases.set(familyKey(lower), family);
          }
        }
        this.availableByLowerFamily = map;
      }
    } catch {
      this.availableByLowerFamily = null;
    }
  }

  private async tryLoad(font: FontName): Promise<boolean> {
    const k = this.key(font);
    if (this.loaded.has(k)) return true;
    if (this.failed.has(k)) return false;

    try {
      await figma.loadFontAsync(font);
      this.loaded.add(k);
      return true;
    } catch {
      this.failed.add(k);
      return false;
    }
  }

  private async tryLoadFamily(family: string, styleCandidates: string[]): Promise<FontName | null> {
    if (this.availableByLowerFamily) {
      const fontsForFamily = this.availableByLowerFamily.get(family.toLowerCase());
      const candidates = fontsForFamily ?? this.familyAliases.get(familyKey(family));
      if (!candidates?.length) return null;
      // Match best candidate style using exact catalog casing
      for (const wanted of styleCandidates) {
        const match = candidates.find(
          (f) => f.style.toLowerCase().replace(/\s+/g, '') === wanted.toLowerCase().replace(/\s+/g, ''),
        );
        if (match && (await this.tryLoad(match))) {
          return match;
        }
      }
      // Fallback to first available style in the SAME family before switching families
      const fallbackSameFamily =
        candidates.find((f) => /regular|normal|book/i.test(f.style)) ?? candidates[0];
      if (fallbackSameFamily && (await this.tryLoad(fallbackSameFamily))) {
        return fallbackSameFamily;
      }
      return null;
    }

    // Fallback path when listAvailableFontsAsync is unavailable
    for (const style of styleCandidates) {
      const candidate: FontName = { family, style };
      if (await this.tryLoad(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private recordFallback(requested: string, used: FontName): void {
    const usedLabel = `${used.family} (${used.style})`;
    const mapKey = `${requested}=>${usedLabel}`;
    const existing = this.fallbacks.get(mapKey);
    if (existing) {
      existing.count += 1;
    } else {
      this.fallbacks.set(mapKey, { requested, used: usedLabel, count: 1 });
    }
  }

  async resolveAndLoad(typo?: TypographyStyle): Promise<FontName> {
    await (this.catalogReady ??= this.ensureCatalog());

    const requestedFamily = typo?.fontFamily || 'Inter';
    const weight = typo?.fontWeight ?? 400;
    const isItalic = typo?.fontStyle === 'ITALIC';
    const requestedLabel = `${requestedFamily} (${weight}${isItalic ? ' Italic' : ''})`;
    const styleCandidates = getStyleCandidates(weight, isItalic);
    if (typo?.fontStyleName) styleCandidates.unshift(typo.fontStyleName);

    // 1. Try exact requested family across matching weight styles
    const exact = await this.tryLoadFamily(requestedFamily, styleCandidates);
    if (exact) {
      // If requested weight was bold/semibold/italic but only Regular existed, report weight substitution
      const primaryWanted = styleCandidates[0]?.toLowerCase().replace(/\s+/g, '') ?? 'regular';
      const gotNorm = exact.style.toLowerCase().replace(/\s+/g, '');
      if (gotNorm !== primaryWanted && weight !== 400) {
        this.recordFallback(requestedLabel, exact);
      }
      return exact;
    }

    // Captures made before 1.8.24 can name a weight in the family ("Poppins
    // Medium", "Figtree Light" for a whole variable font).
    const parts = splitFontName(requestedFamily);
    if (parts.family !== requestedFamily) {
      const face = parts.weight !== undefined && weight === 400 ? parts.weight : weight;
      const base = await this.tryLoadFamily(parts.family, getStyleCandidates(face, isItalic || !!parts.italic));
      if (base) return base;
    }

    // 2. Try declared CSS fallback families in order
    if (typo?.fontFallbacks) {
      for (const fallbackFamily of typo.fontFallbacks) {
        if (!fallbackFamily || fallbackFamily.toLowerCase() === requestedFamily.toLowerCase()) {
          continue;
        }
        const matched = await this.tryLoadFamily(fallbackFamily, styleCandidates);
        if (matched) {
          this.recordFallback(requestedLabel, matched);
          return matched;
        }
      }
    }

    // 3. Safe universal Figma fallbacks (Inter -> Roboto)
    for (const safeFamily of ['Inter', 'Roboto']) {
      const matched = await this.tryLoadFamily(safeFamily, styleCandidates);
      if (matched) {
        if (requestedFamily.toLowerCase() !== safeFamily.toLowerCase()) {
          this.recordFallback(requestedLabel, matched);
        }
        return matched;
      }
      const regular: FontName = { family: safeFamily, style: 'Regular' };
      if (await this.tryLoad(regular)) {
        this.recordFallback(requestedLabel, regular);
        return regular;
      }
    }

    // Final guaranteed fallback
    const fallback: FontName = { family: 'Inter', style: 'Regular' };
    await figma.loadFontAsync(fallback);
    this.loaded.add(this.key(fallback));
    this.recordFallback(requestedLabel, fallback);
    return fallback;
  }

  getFallbackReport(): FontFallbackRecord[] {
    return Array.from(this.fallbacks.values());
  }
}
