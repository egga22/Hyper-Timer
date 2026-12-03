import { simulateCourse } from './course.mjs';

self.onmessage = ({ data: { racers, seed, rank } }) => {
  try {
    const { frames, order } = simulateCourse(racers, seed);
    if (!Number.isInteger(rank) || rank < 1 || rank > order.length) {
      throw new Error('The selected finish rank is outside the race field.');
    }
    self.postMessage({ frames, order, player: order[rank - 1] }, frames.map(frame => frame.buffer));
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
