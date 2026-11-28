// A tiny shared value the background shader reads every frame: how "busy" the app is.
// 0 = idle, around 1 = a request is in flight. Kept outside React so the render loop never re-renders anything.
let energy = 0

export const setEnergy = (v: number) => {
  energy = v
}
export const getEnergy = () => energy
