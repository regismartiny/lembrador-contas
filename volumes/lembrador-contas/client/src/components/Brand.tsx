import React, { useId } from 'react';

/**
 * Marca oficial do Lembrador de Contas.
 *
 * Símbolo: recibo branco sobre um quadrado arredondado com gradiente
 * violeta → fúcsia, com um selo verde de “pago” (check). O mesmo desenho
 * vetorial gera os PNGs de `src/public/{android,ios}` e o `favicon.ico`
 * (ver `scripts/generate-brand-icons.py` e `docs/identidade-visual.md`).
 */
export function BrandMark({
  size = 36,
  className = '',
}: {
  size?: number;
  className?: string;
}): React.ReactElement {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const gradientId = `brand-${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label="Lembrador de Contas"
      className={className}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7C3AED" />
          <stop offset="1" stopColor="#C026D3" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill={`url(#${gradientId})`} />
      {/* Recibo */}
      <path
        d="M22 14h20v32l-4-3-4 3-4-3-4 3-4-3-4 3Z"
        fill="#ffffff"
      />
      <path
        d="M27 22h10M27 28h10M27 34h6"
        stroke="#7C3AED"
        strokeWidth="3"
        strokeLinecap="round"
      />
      {/* Selo de pago */}
      <circle cx="42" cy="42" r="9" fill="#059669" stroke="#ffffff" strokeWidth="2" />
      <path
        d="M37.2 42.2 40.4 45.4 46.8 38.6"
        fill="none"
        stroke="#ffffff"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function BrandLockup({
  size = 36,
  className = '',
}: {
  size?: number;
  className?: string;
}): React.ReactElement {
  return (
    <span className={`flex items-center gap-3 ${className}`}>
      <BrandMark size={size} />
      <span className="text-sm font-black tracking-tight leading-none">
        Lembrador de Contas
      </span>
    </span>
  );
}
