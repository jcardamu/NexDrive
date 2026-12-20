import React, { useMemo } from 'react';
import QRCode from 'qrcode';

interface LocalQrCodeProps {
  value: string;
  size?: number;
  quietZone?: number;
  fgColor?: string;
  bgColor?: string;
  title?: string;
  className?: string;
}

/**
 * 100% local, synchronous SVG QR code renderer built on the already-installed
 * `qrcode` package. Never calls external image APIs and avoids raw HTML injection.
 */
export const LocalQrCode: React.FC<LocalQrCodeProps> = ({
  value,
  size = 184,
  quietZone = 2,
  fgColor = '#0f172a',
  bgColor = '#ffffff',
  title = 'Código QR',
  className,
}) => {
  const { pathData, totalModules } = useMemo(() => {
    if (!value) return { pathData: '', totalModules: 21 };
    const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
    const count = qr.modules.size;
    const data = qr.modules.data;
    const parts: string[] = [];

    for (let row = 0; row < count; row++) {
      let runStart = -1;
      for (let col = 0; col <= count; col++) {
        const isDark = col < count && data[row * count + col] !== 0;
        if (isDark && runStart === -1) {
          runStart = col;
        } else if (!isDark && runStart !== -1) {
          const x = runStart + quietZone;
          const y = row + quietZone;
          const w = col - runStart;
          parts.push(`M${x},${y}h${w}v1h-${w}z`);
          runStart = -1;
        }
      }
    }

    return {
      pathData: parts.join(''),
      totalModules: count + quietZone * 2,
    };
  }, [value, quietZone]);

  if (!value) {
    return null;
  }

  return (
    <svg
      role="img"
      aria-label={title}
      width={size}
      height={size}
      viewBox={`0 0 ${totalModules} ${totalModules}`}
      shapeRendering="crispEdges"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>{title}</title>
      <rect width={totalModules} height={totalModules} fill={bgColor} />
      <path d={pathData} fill={fgColor} />
    </svg>
  );
};
