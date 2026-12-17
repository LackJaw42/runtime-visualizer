package main

import "fmt"

type Cart struct{ Total int }

func (c *Cart) Add(price int) int {
	c.Total += subtotal(price, 2)
	return c.Total
}

func subtotal(price, quantity int) int {
	return price * quantity
}

func main() {
	c := Cart{}
	for _, price := range []int{12, 8, 20} {
		fmt.Println(c.Add(price))
	}
}
