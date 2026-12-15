/*! Iconoir Regular · https://iconoir.com
 * MIT License
 *
 * Copyright (c) 2021 Luca Burgio
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'

type Shape = string | readonly ['path' | 'circle' | 'rect', Readonly<Record<string, string | number>>]
type IconSpec = readonly Shape[]

// Task styles address the track separately from the tick, dots and animated arc.
const RING: Shape = ['circle', { cx: 12, cy: 12, r: 10 }]

// Iconoir's 24px paths, rounded to hundredths. Keep the application names at
// call sites so a glyph can change independently of the action it represents.
const ICONS = {
  plus: ['M6 12H12M18 12H12M12 12V6M12 12V18'],
  'square-pen': [
    'M3 21L12 21H21',
    'M12.22 5.83L15.05 3L20 7.95L17.17 10.78M12.22 5.83L6.62 11.44C6.43 11.62 6.32 11.88 6.32 12.14L6.32 16.68L10.86 16.68C11.12 16.68 11.38 16.57 11.56 16.38L17.17 10.78M12.22 5.83L17.17 10.78',
  ],
  square: ['M21 3.6V20.4C21 20.73 20.73 21 20.4 21H3.6C3.27 21 3 20.73 3 20.4V3.6C3 3.27 3.27 3 3.6 3H20.4C20.73 3 21 3.27 21 3.6Z'],
  minus: ['M6 12H18'],
  close: ['M6.76 17.24L12 12M17.24 6.76L12 12M12 12L6.76 6.76M12 12L17.24 17.24'],
  trash: [
    'M3.04 4.29C3.01 4.11 3.08 3.92 3.23 3.81C3.93 3.32 6.31 2 12 2C17.69 2 20.07 3.32 20.77 3.81C20.92 3.92 20.99 4.11 20.96 4.29L19.26 17.04C19.1 18.27 18.36 19.36 17.28 19.98L16.96 20.16C13.89 21.92 10.11 21.92 7.04 20.16L6.72 19.98C5.64 19.36 4.9 18.27 4.74 17.04L3.04 4.29Z',
    'M3 5C5.57 7.67 18.43 7.67 21 5',
  ],
  folder: ['M2 11V4.6C2 4.27 2.27 4 2.6 4H8.78C8.92 4 9.06 4.05 9.17 4.14L12.33 6.86C12.44 6.95 12.58 7 12.72 7H21.4C21.73 7 22 7.27 22 7.6V11M2 11V19.4C2 19.73 2.27 20 2.6 20H21.4C21.73 20 22 19.73 22 19.4V11M2 11H22'],
  // Open variant of the Iconoir folder.
  'folder-open': ['M2 19V5a1 1 0 0 1 1-1h6l3.5 3H20a1 1 0 0 1 1 1v1', 'M2 19l3-8h18l-3 9H3a1 1 0 0 1-1-1Z'],
  file: [
    'M4 21.4V2.6C4 2.27 4.27 2 4.6 2H16.25C16.41 2 16.56 2.06 16.68 2.18L19.82 5.32C19.94 5.44 20 5.59 20 5.75V21.4C20 21.73 19.73 22 19.4 22H4.6C4.27 22 4 21.73 4 21.4Z',
    'M16 2V5.4C16 5.73 16.27 6 16.6 6H20',
  ],
  'message-circle': ['M12 22C17.52 22 22 17.52 22 12C22 6.48 17.52 2 12 2C6.48 2 2 6.48 2 12C2 13.82 2.49 15.53 3.34 17L2.5 21.5L7 20.66C8.47 21.51 10.18 22 12 22Z'],
  // Editor search controls use the familiar Aa, whole-word and .* notation.
  'case-sensitive': ['M2 18 7 6l5 12M4 14h6M21 10v8', ['circle', { cx: 17.5, cy: 14, r: 3.5 }]],
  'whole-word': ['M9 8v7M15 4v11M3 18v2h18v-2', ['circle', { cx: 6, cy: 12, r: 3 }], ['circle', { cx: 18, cy: 12, r: 3 }]],
  regex: [['circle', { cx: 6, cy: 18, r: 1.25, fill: 'currentColor' }], 'M15 3v12M10 6l10 6M10 12l10-6'],
  replace: ['M20 6H9a4 4 0 0 0-4 4v6m-3-3 3 3 3-3', 'M12 13h8v6h-8Z'],
  'replace-all': ['M20 5H9a4 4 0 0 0-4 4v6m-3-3 3 3 3-3', 'M11 11h7v6h-7ZM15 20h6v-5'],
  'file-search': [
    'M20 12V5.75C20 5.59 19.94 5.44 19.82 5.32L16.68 2.18C16.56 2.06 16.41 2 16.25 2H4.6C4.27 2 4 2.27 4 2.6V21.4C4 21.73 4.27 22 4.6 22H11',
    'M8 10H16M8 6H12M8 14H11',
    'M20.5 20.5L22 22',
    'M15 18C15 19.66 16.34 21 18 21C18.83 21 19.58 20.66 20.12 20.12C20.67 19.58 21 18.83 21 18C21 16.34 19.66 15 18 15C16.34 15 15 16.34 15 18Z',
    'M16 2V5.4C16 5.73 16.27 6 16.6 6H20',
  ],
  'file-code': ['M13.5 6L10 18.5', 'M6.5 8.5L3 12L6.5 15.5', 'M17.5 8.5L21 12L17.5 15.5'],
  'file-image': [
    'M21 3.6V20.4C21 20.73 20.73 21 20.4 21H3.6C3.27 21 3 20.73 3 20.4V3.6C3 3.27 3.27 3 3.6 3H20.4C20.73 3 21 3.27 21 3.6Z',
    'M3 16L10 13L21 18',
    'M16 10C14.9 10 14 9.1 14 8C14 6.9 14.9 6 16 6C17.1 6 18 6.9 18 8C18 9.1 17.1 10 16 10Z',
  ],
  'file-text': [
    'M4 21.4V2.6C4 2.27 4.27 2 4.6 2H16.25C16.41 2 16.56 2.06 16.68 2.18L19.82 5.32C19.94 5.44 20 5.59 20 5.75V21.4C20 21.73 19.73 22 19.4 22H4.6C4.27 22 4 21.73 4 21.4Z',
    'M8 10L16 10',
    'M8 18L16 18',
    'M8 14L12 14',
    'M16 2V5.4C16 5.73 16.27 6 16.6 6H20',
  ],
  'chevron-left': ['M15 6L9 12L15 18'],
  'chevron-right': ['M9 6L15 12L9 18'],
  'chevron-down': ['M6 9L12 15L18 9'],
  'chevron-up': ['M6 15L12 9L18 15'],
  'arrow-down': ['M12 3L12 21M12 21L20.5 12.5M12 21L3.5 12.5'],
  'arrow-left': ['M21 12L3 12M3 12L11.5 3.5M3 12L11.5 20.5'],
  'arrow-right': ['M3 12L21 12M21 12L12.5 3.5M21 12L12.5 20.5'],
  'rotate-cw': [
    'M21.89 13.5C21.16 18.31 17.01 22 12 22C6.48 22 2 17.52 2 12C2 6.48 6.48 2 12 2C16.1 2 19.62 4.47 21.17 8',
    'M17 8H21.4C21.73 8 22 7.73 22 7.4V3',
  ],
  'mouse-pointer': ['M19.5 9.97C20.71 10.46 20.62 12.19 19.37 12.55L13.06 14.37L10.18 20.26C9.61 21.43 7.88 21.22 7.61 19.95L4.68 6.26C4.45 5.18 5.51 4.29 6.53 4.7L19.5 9.97Z'],
  // Keep one diagonal of expand/collapse at toolbar size.
  maximize: ['M15 9L20 4M20 4V8M20 4H16', 'M9 15L4 20M4 20V16M4 20H8'],
  minimize: ['M4 20L9 15M9 15V19M9 15H5', 'M20 4L15 9M15 9V5M15 9H19'],
  dot: [['circle', { cx: 12, cy: 12, r: 6, fill: 'currentColor', stroke: 'none' }]],
  check: ['M5 13L9 17L19 7'],
  'check-check': [
    'M1.5 12.5L5.58 16.58C5.81 16.81 6.19 16.81 6.42 16.58L9 14',
    'M16 7L12 11',
    'M7 12L11.58 16.58C11.81 16.81 12.19 16.81 12.42 16.58L22 7',
  ],
  'calendar-clock': [
    'M15 4V2M15 4V6M15 4H10.5M3 10V19C3 20.1 3.9 21 5 21H19C20.1 21 21 20.1 21 19V10H3Z',
    'M3 10V6C3 4.9 3.9 4 5 4H7',
    'M7 2V6',
    'M21 10V6C21 4.9 20.1 4 19 4H18.5',
  ],
  timer: [
    'M9 2L15 2',
    'M12 10L12 14',
    'M12 22C16.42 22 20 18.42 20 14C20 9.58 16.42 6 12 6C7.58 6 4 9.58 4 14C4 18.42 7.58 22 12 22Z',
  ],
  'list-filter': ['M3 6H21', 'M7 12L17 12', 'M11 18L13 18'],
  search: [
    'M17 17L21 21',
    'M3 11C3 15.42 6.58 19 11 19C13.21 19 15.22 18.1 16.66 16.65C18.11 15.2 19 13.21 19 11C19 6.58 15.42 3 11 3C6.58 3 3 6.58 3 11Z',
  ],
  'arrow-down-up': ['M10 14H2', 'M8 10H2', 'M6 6H2', 'M12 18H2', 'M19 20V4M19 20L22 17M19 20L16 17M19 4L22 7M19 4L16 7'],
  pencil: ['M14.36 5.65L15.84 4.17C16.62 3.39 17.89 3.39 18.67 4.17L20.09 5.59C20.87 6.37 20.87 7.63 20.09 8.41L18.61 9.89M14.36 5.65L4.75 15.27C4.42 15.6 4.21 16.04 4.17 16.51L3.93 19.25C3.87 19.87 4.39 20.38 5.01 20.33L7.75 20.09C8.22 20.05 8.66 19.84 8.99 19.51L18.61 9.89M14.36 5.65L18.61 9.89'],
  play: ['M6.91 4.54C6.51 4.3 6 4.59 6 5.05V18.95C6 19.41 6.51 19.7 6.91 19.46L18.63 12.52C19.02 12.28 19.02 11.72 18.63 11.48L6.91 4.54Z'],
  clock: [RING, 'M12 6L12 12L18 12'],
  spinner: ['M21 12a9 9 0 1 1-9-9'],
  send: ['M12 21L12 3M12 3L20.5 11.5M12 3L3.5 11.5'],
  stop: [RING, ['rect', { x: 8, y: 8, width: 8, height: 8, rx: 1, fill: 'currentColor', stroke: 'none' }]],
  gear: [
    'M12 15C13.66 15 15 13.66 15 12C15 10.34 13.66 9 12 9C10.34 9 9 10.34 9 12C9 13.66 10.34 15 12 15Z',
    'M19.62 10.4L18.52 7.74L20 6L18 4L16.26 5.48L13.56 4.37L12.94 2H10.98L10.35 4.4L7.7 5.52L6 4L4 6L5.45 7.79L4.37 10.45L2 11V13L4.4 13.66L5.52 16.3L4 18L6 20L7.79 18.54L10.4 19.61L11 22H13L13.6 19.61L16.26 18.52C16.7 18.83 18 20 18 20L20 18L18.52 16.25L19.61 13.6L22 12.98L22 11L19.62 10.4Z',
  ],
  'sliders-horizontal': [
    'M6.75 17.28L5.33 7.28C5.15 6.08 6.09 5 7.31 5H10.69C11.91 5 12.85 6.08 12.67 7.28L11.25 17.28C11.1 18.27 10.26 19 9.27 19H8.73C7.74 19 6.9 18.27 6.75 17.28Z',
    'M2 12L6 12M22 12L12 12',
  ],
  palette: [
    'M20.51 9.54C20.42 9.78 20.29 10 20.12 10.19C19.95 10.37 19.74 10.52 19.51 10.63C18.28 11.18 17.23 12.07 16.5 13.2C15.77 14.33 15.37 15.65 15.37 17C15.37 17.47 15.42 17.94 15.51 18.4C15.57 18.68 15.57 18.97 15.52 19.26C15.47 19.54 15.36 19.81 15.2 20.05C15.06 20.26 14.89 20.44 14.68 20.58C14.47 20.72 14.24 20.81 13.99 20.85C13.46 20.95 12.91 21 12.37 21C11.16 21 9.97 20.76 8.86 20.29C7.75 19.82 6.74 19.13 5.9 18.27C5.07 17.4 4.41 16.37 3.97 15.25C3.54 14.13 3.33 12.93 3.37 11.72C3.45 9.47 4.36 7.33 5.93 5.72C7.49 4.11 9.61 3.14 11.85 3H12.36C14.04 3 15.68 3.47 17.1 4.35C18.53 5.24 19.67 6.5 20.42 8C20.65 8.47 20.68 9.02 20.51 9.52V9.54Z',
    'M8 16.01L8.01 16',
    'M6 12.01L6.01 12',
    'M8 8.01L8.01 8',
    'M12 6.01L12.01 6',
    'M16 8.01L16.01 8',
  ],
  cpu: [
    'M8 15.4V8.6C8 8.27 8.27 8 8.6 8H15.4C15.73 8 16 8.27 16 8.6V15.4C16 15.73 15.73 16 15.4 16H8.6C8.27 16 8 15.73 8 15.4Z',
    'M20 4.6V19.4C20 19.73 19.73 20 19.4 20H4.6C4.27 20 4 19.73 4 19.4V4.6C4 4.27 4.27 4 4.6 4H19.4C19.73 4 20 4.27 20 4.6Z',
    'M17 4V2',
    'M12 4V2',
    'M7 4V2',
    'M7 20V22',
    'M12 20V22',
    'M17 20V22',
    'M20 17H22',
    'M20 12H22',
    'M20 7H22',
    'M4 17H2',
    'M4 12H2',
    'M4 7H2',
  ],
  plug: [RING, 'M9 10V14', 'M15 10V14'],
  branch: [
    'M18 8C19.1 8 20 7.1 20 6C20 4.9 19.1 4 18 4C16.9 4 16 4.9 16 6C16 7.1 16.9 8 18 8Z',
    'M6 20C7.1 20 8 19.1 8 18C8 16.9 7.1 16 6 16C4.9 16 4 16.9 4 18C4 19.1 4.9 20 6 20Z',
    'M6 16V3',
    'M8 18H9C12.5 18 18 15.9 18 9.5V8',
  ],
  external: ['M21 3L15 3M21 3L12 12M21 3V9', 'M21 13V19C21 20.1 20.1 21 19 21H5C3.9 21 3 20.1 3 19V5C3 3.9 3.9 3 5 3H11'],
  help: [
    'M9 6V18',
    'M15 6V18',
    'M9 6C9 4.34 7.66 3 6 3C4.34 3 3 4.34 3 6C3 7.66 4.34 9 6 9H18C19.66 9 21 7.66 21 6C21 4.34 19.66 3 18 3C16.34 3 15 4.34 15 6',
    'M9 18C9 19.66 7.66 21 6 21C4.34 21 3 19.66 3 18C3 16.34 4.34 15 6 15H18C19.66 15 21 16.34 21 18C21 19.66 19.66 21 18 21C16.34 21 15 19.66 15 18',
  ],
  // sidebar-collapse without a directional cue, shared by both rail states.
  sidebar: [
    'M19 21L5 21C3.9 21 3 20.1 3 19L3 5C3 3.9 3.9 3 5 3L19 3C20.1 3 21 3.9 21 5L21 19C21 20.1 20.1 21 19 21Z',
    'M9.5 21V3',
  ],
  tasks: [
    'M9 6L20 6',
    'M3.8 5.8L4.6 6.6L6.6 4.6',
    'M3.8 11.8L4.6 12.6L6.6 10.6',
    'M3.8 17.8L4.6 18.6L6.6 16.6',
    'M9 12L20 12',
    'M9 18L20 18',
  ],
  diff: [
    'M18 21C19.1 21 20 20.1 20 19C20 17.9 19.1 17 18 17C16.9 17 16 17.9 16 19C16 20.1 16.9 21 18 21Z',
    'M6 7C7.1 7 8 6.1 8 5C8 3.9 7.1 3 6 3C4.9 3 4 3.9 4 5C4 6.1 4.9 7 6 7Z',
    'M18 17V7C18 7 18 5 16 5H13',
    'M6 7V17C6 17 6 19 8 19H11',
    'M15 7.5L12.5 5L15 2.5',
    'M8.5 16.5L11 19L8.5 21.5',
  ],
  globe: [
    RING,
    'M2.5 12.5L8 14.5L7 18L8 21',
    'M17 20.5L16.5 18L14 17V13.5L17 12.5L21.5 13',
    'M19 5.5L18.5 7L15 7.5V10.5L17.5 9.5H19.5L21.5 10.5',
    'M2.5 10.5L5 8.5L7.5 8L9.5 5L8.5 3',
  ],
  network: [
    ['rect', { x: 3, y: 2, width: 7, height: 5, rx: 0.6 }],
    ['rect', { x: 8.5, y: 17, width: 7, height: 5, rx: 0.6 }],
    ['rect', { x: 14, y: 2, width: 7, height: 5, rx: 0.6 }],
    'M6.5 7V10.5C6.5 11.6 7.4 12.5 8.5 12.5H15.5C16.6 12.5 17.5 11.6 17.5 10.5V7',
    'M12 12.5V17',
  ],
  terminal: ['M13 17H20', 'M5 7L10 12L5 17'],
  shield: ['M5 18L3.13 4.91C3.06 4.4 3.39 3.91 3.9 3.8L11.57 2.1C11.85 2.03 12.15 2.03 12.43 2.1L20.1 3.8C20.61 3.91 20.94 4.4 20.87 4.91L19 18C18.93 18.5 18.5 21.5 12 21.5C5.5 21.5 5.07 18.5 5 18Z'],
  copy: [
    'M19.4 20H9.6C9.27 20 9 19.73 9 19.4V9.6C9 9.27 9.27 9 9.6 9H19.4C19.73 9 20 9.27 20 9.6V19.4C20 19.73 19.73 20 19.4 20Z',
    'M15 9V4.6C15 4.27 14.73 4 14.4 4H4.6C4.27 4 4 4.27 4 4.6V14.4C4 14.73 4.27 15 4.6 15H9',
  ],
  rewind: [
    'M4.5 8C8.5 8 11 8 15 8C15 8 15 8 15 8C15 8 20 8 20 12.71C20 18 15 18 15 18C11.57 18 9.71 18 6.29 18',
    'M7.5 11.5C6.13 10.13 5.37 9.37 4 8C5.37 6.63 6.13 5.87 7.5 4.5',
  ],
  database: [
    'M5 12V18C5 18 5 21 12 21C19 21 19 18 19 18V12',
    'M5 6V12C5 12 5 15 12 15C19 15 19 12 19 12V6',
    'M12 3C19 3 19 6 19 6C19 6 19 9 12 9C5 9 5 6 5 6C5 6 5 3 12 3Z',
  ],
  model: ['M3 12C9.27 12 12 9.36 12 3C12 9.36 14.71 12 21 12C14.71 12 12 14.71 12 21C12 14.71 9.27 12 3 12Z'],
  // Hanekawa’s original mark.
  cat: [
    'M3.375 18.075V5.925l4.65 3.9c2.595-1.08 5.4-1.08 7.95 0l4.65-3.9v12.15',
    'M1.8 18.075h20.4',
    'M9.075 13.875h.015',
    'M14.925 13.875h.015',
  ].map((d) => ['path', { d, 'stroke-width': 2.25 }] as const),
  overview: [
    'M14 20.4V14.6C14 14.27 14.27 14 14.6 14H20.4C20.73 14 21 14.27 21 14.6V20.4C21 20.73 20.73 21 20.4 21H14.6C14.27 21 14 20.73 14 20.4Z',
    'M3 20.4V14.6C3 14.27 3.27 14 3.6 14H9.4C9.73 14 10 14.27 10 14.6V20.4C10 20.73 9.73 21 9.4 21H3.6C3.27 21 3 20.73 3 20.4Z',
    'M14 9.4V3.6C14 3.27 14.27 3 14.6 3H20.4C20.73 3 21 3.27 21 3.6V9.4C21 9.73 20.73 10 20.4 10H14.6C14.27 10 14 9.73 14 9.4Z',
    'M3 9.4V3.6C3 3.27 3.27 3 3.6 3H9.4C9.73 3 10 3.27 10 3.6V9.4C10 9.73 9.73 10 9.4 10H3.6C3.27 10 3 9.73 3 9.4Z',
  ],
  agent: ['M20.78 13.35L13.48 21.37C12.69 22.25 11.31 22.25 10.52 21.37L3.22 13.35C2.53 12.58 2.53 11.42 3.22 10.65L10.52 2.63C11.31 1.75 12.69 1.75 13.48 2.63L20.78 10.65C21.47 11.42 21.47 12.58 20.78 13.35Z'],
  circle: [RING],
  'check-circle': [RING, 'M7 12.5L10 15.5L17 8.5'],
  'progress-ring': [RING, 'M12 2a10 10 0 0 1 10 10'],
  'circle-ellipsis': [RING, ['path', { d: 'M7 12h.01M12 12h.01M17 12h.01', 'stroke-width': 2.5 }]],
  'x-circle': [RING, 'M9.17 14.83L12 12M14.83 9.17L12 12M12 12L9.17 9.17M12 12L14.83 14.83'],
  'alert-circle': [RING, 'M12 7L12 13', 'M12 17.01L12.01 17'],
  info: [RING, 'M12 11.5V16.5', 'M12 7.51L12.01 7.5'],
  'triangle-alert': [
    'M20.04 21H3.96C2.42 21 1.46 19.34 2.22 18L10.27 4.02C11.04 2.68 12.96 2.68 13.73 4.02L21.78 18C22.54 19.34 21.58 21 20.04 21Z',
    'M12 9V13',
    'M12 17.01L12.01 17',
  ],
  // Round caps keep the menu dots solid at small sizes.
  more: [['path', { d: 'M4 12h.01M12 12h.01M20 12h.01', 'stroke-width': 2.5 }]],
  eye: [
    'M3 13C6.6 5 17.4 5 21 13',
    'M12 17C10.34 17 9 15.66 9 14C9 12.34 10.34 11 12 11C13.66 11 15 12.34 15 14C15 15.66 13.66 17 12 17Z',
  ],
  'eye-off': ['M19.5 16L17.02 12.6', 'M12 17.5V14', 'M4.5 16L6.97 12.61', 'M3 8C6.6 16 17.4 16 21 8'],
  'fold-vertical': ['M17 4L12 9L7 4', 'M17 20L12 15L7 20'],
  'chart-bar': [
    'M3 20H21',
    'M6 16V10',
    'M12 16V5',
    'M18 16V12',
  ],
  package: [
    'M21 7.35L21 16.65C21 16.86 20.88 17.07 20.69 17.17L12.29 21.84C12.11 21.94 11.89 21.94 11.71 21.84L3.31 17.17C3.12 17.07 3 16.86 3 16.65L3 7.35C3 7.14 3.12 6.93 3.31 6.83L11.71 2.16C11.89 2.06 12.11 2.06 12.29 2.16L20.69 6.83C20.88 6.93 21 7.14 21 7.35Z',
    'M3.53 7.29L11.71 11.84C11.89 11.94 12.11 11.94 12.29 11.84L20.5 7.28',
    'M12 21L12 12',
  ],
} as const satisfies Record<string, IconSpec>

export type IconName = keyof typeof ICONS

export function icon(name: IconName, className = 'icon'): SVGSVGElement {
  const spec: IconSpec = ICONS[name]
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', className)
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '24')
  svg.setAttribute('height', '24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  // Decorative by default: every caller sits inside a button that already
  // carries an `aria-label`, and a second name would be read out twice.
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')

  for (const shape of spec) {
    const [tag, attrs] = typeof shape === 'string' ? ['path', { d: shape }] : shape
    const node = document.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
    // `append()` in `dom.ts` is typed for an HTMLElement parent; an SVG element
    // is not one, so this file does its own appending.
    svg.appendChild(node)
  }
  return svg
}
