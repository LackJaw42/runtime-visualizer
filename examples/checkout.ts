class Cart {
  total: number = 0
  add(price: number): number {
    this.total += price
    return this.total
  }
}
function checkout(prices: number[]) {
  const cart = new Cart()
  return prices.map(price => cart.add(price))
}
console.log(checkout([12, 8, 20]))
