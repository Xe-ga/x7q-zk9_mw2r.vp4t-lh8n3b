// Квадратные обложки заполняют рамку целиком (допуск — пара процентов на округление).
// Все остальные, включая коробки DS, ничем не обрезаются: встают целиком, а поля заполняет их размытая копия.
export const NEAR_SQUARE = { min: 0.97, max: 1.03 };
export const isNearSquare = (w: number, h: number) => {
  const r = w / h;
  return r >= NEAR_SQUARE.min && r <= NEAR_SQUARE.max;
};

// Карточки в каталоге повторяют форму своей обложки: вертикальные коробки выше, широкие ниже.
// Слишком вытянутые картинки ограничиваем, чтобы карточка не стала полоской; такие встают целиком на размытом фоне.
export const FRAME = { min: 0.55, max: 1.5 };
export const frameRatio = (w: number, h: number) => {
  const r = w / h;
  return Math.min(FRAME.max, Math.max(FRAME.min, r));
};
/** Рамка точно повторяет картинку — обрезать нечего. */
export const fitsFrame = (w: number, h: number) => {
  const r = w / h;
  return r >= FRAME.min && r <= FRAME.max;
};
