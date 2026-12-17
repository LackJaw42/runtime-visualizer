from time import sleep

class Cart:
    def __init__(self):
        self.total = 0

    def add(self, price, quantity):
        sleep(.25)
        self.total += subtotal(price, quantity)
        return self.total

    def charge(self):
        sleep(.4)
        return round(self.total * 1.08, 2)

def subtotal(price, quantity):
    sleep(.15)
    return price * quantity

def checkout():
    cart = Cart()
    for price, quantity in [(12, 2), (8, 3), (20, 1)]:
        cart.add(price, quantity)
    return cart.charge()

print(checkout())
