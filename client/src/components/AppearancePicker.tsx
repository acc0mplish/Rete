import { useEffect, useState } from 'react';
import './appearancePicker.css';
import { optionValues } from './appearanceOptions';
import type { AppearanceOptions } from './appearanceOptions';

type Lang = 'ko' | 'en';
type Field = keyof AppearanceOptions;
type Bilingual = Record<Lang, string>;

interface OptionEntry {
  value: string;
  label: Bilingual;
}

interface FieldSpec {
  field: Field;
  label: Bilingual;
  options: readonly OptionEntry[];
}

export interface AppearancePickerProps {
  value: AppearanceOptions;
  onChange: (patch: Partial<AppearanceOptions>) => void;
  lang: Lang;
}

function entries<T extends string>(values: readonly T[], labels: Record<T, Bilingual>): OptionEntry[] {
  return values.map(option => ({ value: option, label: labels[option] }));
}

function isAllowed<T extends string>(allowed: readonly T[], candidate: string): candidate is T {
  return allowed.some((item) => item === candidate);
}

const FIELDS: readonly FieldSpec[] = [
  {
    field: 'brandTheme',
    label: { ko: '브랜드 테마', en: 'Brand theme' },
    options: entries(optionValues.brandTheme, {
      klic: { ko: 'KLIC', en: 'KLIC' },
      'royal-blue': { ko: '로열 블루', en: 'Royal Blue' },
      navy: { ko: '네이비', en: 'Navy' },
      emerald: { ko: '에메랄드', en: 'Emerald' },
      violet: { ko: '바이올렛', en: 'Violet' },
      ocean: { ko: '오션 블루', en: 'Ocean Blue' },
    }),
  },
  {
    field: 'surface',
    label: { ko: '표면 스타일', en: 'Surface style' },
    options: entries(optionValues.surface, {
      'solid-glass': { ko: '솔리드 글래스', en: 'Solid Glass' },
      flat: { ko: '플랫', en: 'Flat' },
      glass: { ko: '글래스', en: 'Glass' },
      'liquid-glass': { ko: '리퀴드 글래스', en: 'Liquid Glass' },
    }),
  },
  {
    field: 'fontSans',
    label: { ko: '본문 글꼴', en: 'Body font' },
    options: entries(optionValues.fontSans, {
      pretendard: { ko: 'Pretendard', en: 'Pretendard' },
      spoqa: { ko: 'Spoqa Han Sans Neo', en: 'Spoqa Han Sans Neo' },
      wanted: { ko: 'Wanted Sans', en: 'Wanted Sans' },
      suit: { ko: 'SUIT', en: 'SUIT' },
      paperlogy: { ko: 'Paperlogy', en: 'Paperlogy' },
      noto: { ko: 'Noto Sans KR', en: 'Noto Sans KR' },
    }),
  },
  {
    field: 'fontMono',
    label: { ko: '고정폭 글꼴', en: 'Monospace font' },
    options: entries(optionValues.fontMono, {
      jetbrains: { ko: 'JetBrains Mono', en: 'JetBrains Mono' },
      geist: { ko: 'Geist Mono', en: 'Geist Mono' },
      system: { ko: '시스템 고정폭', en: 'System Mono' },
    }),
  },
  {
    field: 'fontSize',
    label: { ko: '글자 크기', en: 'Font size' },
    options: entries(optionValues.fontSize, {
      md: { ko: '보통', en: 'Medium' },
      sm: { ko: '작게', en: 'Small' },
      lg: { ko: '크게', en: 'Large' },
    }),
  },
  {
    field: 'radius',
    label: { ko: '모서리 둥글기', en: 'Corner radius' },
    options: entries(optionValues.radius, {
      default: { ko: '기본', en: 'Default' },
      sharp: { ko: '각짐', en: 'Sharp' },
      rounded: { ko: '둥글게', en: 'Rounded' },
    }),
  },
];

const BRAND_SWATCHES: Record<string, string> = {
  klic: '#0f766e',
  'royal-blue': '#1d4ed8',
  navy: '#1e3a8a',
  emerald: '#047857',
  violet: '#6d28d9',
  ocean: '#2b6fd6',
};

const BRAND_THEME_OPTIONS = FIELDS.find((spec) => spec.field === 'brandTheme')?.options ?? [];

const TEXT: Record<
  Lang,
  {
    managedBrand: string;
    fontNotice: string;
    previewLabel: string;
    previewSample: string;
    paletteLabel: string;
  }
> = {
  ko: {
    managedBrand:
      '브랜드 색상이 브랜딩 설정에 의해 관리되고 있어 브랜드 테마를 변경할 수 없습니다.',
    fontNotice:
      '글꼴은 기기에 설치된 로컬 글꼴만 사용하며, 설치되지 않은 경우 시스템 글꼴로 대체됩니다.',
    previewLabel: '미리보기',
    previewSample: '다람쥐 헌 쳇바퀴에 타고파 123',
    paletteLabel: '브랜드 테마 팔레트',
  },
  en: {
    managedBrand:
      'Brand color is managed by branding settings, so the brand theme cannot be changed.',
    fontNotice:
      'Fonts use only local fonts installed on this device and fall back to system fonts when unavailable.',
    previewLabel: 'Preview',
    previewSample: 'The quick brown fox jumps over the lazy dog 123',
    paletteLabel: 'Brand theme palette',
  },
};

function isManagedBrand(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  return document.documentElement.style.getPropertyValue('--primary').length > 0;
}

export function AppearancePicker({ value, onChange, lang }: AppearancePickerProps) {
  const [managedBrand, setManagedBrand] = useState<boolean>(isManagedBrand);

  useEffect(() => {
    const root = document.documentElement;
    const sync = (): void => setManagedBrand(isManagedBrand());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, []);

  const text = TEXT[lang];

  const update = (field: Field, next: string): void => {
    if (field === 'brandTheme' && managedBrand) {
      return;
    }
    switch (field) {
      case 'brandTheme':
        if (isAllowed(optionValues.brandTheme, next)) {
          onChange({ brandTheme: next });
        }
        return;
      case 'surface':
        if (isAllowed(optionValues.surface, next)) {
          onChange({ surface: next });
        }
        return;
      case 'fontSans':
        if (isAllowed(optionValues.fontSans, next)) {
          onChange({ fontSans: next });
        }
        return;
      case 'fontMono':
        if (isAllowed(optionValues.fontMono, next)) {
          onChange({ fontMono: next });
        }
        return;
      case 'fontSize':
        if (isAllowed(optionValues.fontSize, next)) {
          onChange({ fontSize: next });
        }
        return;
      case 'radius':
        if (isAllowed(optionValues.radius, next)) {
          onChange({ radius: next });
        }
        return;
    }
  };

  return (
    <section className="rete-appearance-picker">
      {FIELDS.map((spec) => {
        const id = `appearance-${spec.field}`;
        const disabled = spec.field === 'brandTheme' && managedBrand;
        return (
          <div key={spec.field}>
            <label htmlFor={id}>{spec.label[lang]}</label>
            <select
              id={id}
              data-testid={id}
              value={value[spec.field]}
              disabled={disabled}
              onChange={(event) => update(spec.field, event.target.value)}
            >
              {spec.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label[lang]}
                </option>
              ))}
            </select>
            {disabled ? (
              <p className="rete-appearance-managed-note">{text.managedBrand}</p>
            ) : null}
          </div>
        );
      })}

      <p className="rete-appearance-font-notice">{text.fontNotice}</p>

      <div className="rete-appearance-preview">
        <span>{text.previewLabel}</span>
        <div className="appearance-palette" role="group" aria-label={text.paletteLabel}>
          {BRAND_THEME_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={value.brandTheme === option.value}
              disabled={managedBrand}
              onClick={() => update('brandTheme', option.value)}
            >
              <span
                className="appearance-palette-dot"
                aria-hidden="true"
                style={{ backgroundColor: BRAND_SWATCHES[option.value] }}
              />
              <span>{option.label[lang]}</span>
            </button>
          ))}
        </div>
        <p className="rete-appearance-sample" lang={lang}>
          {text.previewSample}
        </p>
      </div>
    </section>
  );
}
