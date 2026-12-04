/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // Privacy-geek palette: near-black canvas, cool grey panels, one accent.
        ink: {
          950: '#06070a',
          900: '#0a0c11',
          850: '#0d1016',
          800: '#12151d',
          700: '#1a1f2b',
          600: '#252c3b',
          500: '#39435a',
        },
        mist: {
          100: '#eef1f7',
          300: '#b6bfd1',
          500: '#7d879c',
          700: '#4d5668',
        },
        neon: {
          cyan: '#22d3ee',
          violet: '#a78bfa',
          lime: '#a3e635',
          rose: '#fb7185',
          amber: '#fbbf24',
        },
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        panel: '0 1px 0 0 rgba(255,255,255,0.03) inset, 0 20px 50px -30px rgba(0,0,0,0.9)',
        glow: '0 0 0 1px rgba(34,211,238,0.25), 0 0 30px -10px rgba(34,211,238,0.35)',
      },
      keyframes: {
        'fade-up': {
          '0%': { opacity: '0', transform: 'translateY(6px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' },
        },
      },
      animation: {
        'fade-up': 'fade-up 220ms ease-out both',
        shimmer: 'shimmer 2.2s linear infinite',
      },
    },
  },
  plugins: [],
};
