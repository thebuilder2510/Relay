/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,jsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        relay: {
          bg: '#0D1117',
          surface: '#161B22',
          elevated: '#21262D',
          border: '#30363D',
          'border-subtle': '#21262D',
          text: {
            primary: '#F0F6FC',
            secondary: '#8B949E',
            muted: '#6E7681',
          },
          accent: {
            DEFAULT: '#388BFD',
            hover: '#1F6FEB',
          },
          status: {
            online: '#2EA043',
            read: '#58A6FF',
            error: '#F85149',
            warning: '#D29922',
          },
        },
      },
      fontFamily: {
        sans: ['Inter', 'Geist Sans', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
    },
  },
  plugins: [],
};
