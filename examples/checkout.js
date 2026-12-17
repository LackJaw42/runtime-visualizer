class Cart {
  total = 0
  add(price, quantity) {
    this.total += subtotal(price, quantity)
    return this.total
  }
}
const subtotal = (price, quantity) => price * quantity
async function checkout() {
  const cart = new Cart()
  for (const price of [12, 8, 20]) {
    await new Promise(resolve => setTimeout(resolve, 350))
    cart.add(price, 2)
  }
  return cart.total
}
checkout().then(console.log)
